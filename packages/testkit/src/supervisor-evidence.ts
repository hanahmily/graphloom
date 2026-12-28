// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * A harness for the bug family where a graph takes what the supervisor's
 * recovery produced for its own job's output (#518, #524, #534): from a
 * fixture (the evidence and agent sessions a validator or a graph's decide
 * step reads) it builds the evidence a recovery would have added, and checks
 * that the reader ignores it or asks its own job to restate, never accepts it
 * as its own and never escalates because of it.
 *
 * Supervisor evidence is, per record the graph's own jobs produced:
 * - `work`: a supervisor work job (`work:graphloom.coding-agent/run`) that
 *   returned the same result schema, with the same output;
 * - `check`: a check command the supervisor composed (another command id, run
 *   in the worktree: not a read-only checkout);
 * - `recheck`: a check command of the graph, run again by the supervisor under the graph job's own key.
 * Each comes `appended` after the graph's own, and `replaced` (it stands where
 * the graph's own record stood). Each is made `stamped` (the controller's
 * `origin`, since #545) and `session-only` (no origin; the agent session list
 * tells the dispatch key: the state before #545). A session-only recheck cannot
 * be told from the graph's own job, so it is generated but marked
 * `attributable: false` and not asserted. A recheck imitates a check command only: a recheck reruns checks, never an agent's job.
 */
import { BUILTIN_COMMAND_EXECUTOR_ID } from "@graphloom/sdk";
import type { AgentSessionView, EvidenceRecord, GraphAction, GraphDecision, RunView, ValidationInput, Validator, ValidationResult } from "@graphloom/sdk";

/** The dispatch key of a supervisor's work job. */
export const SUPERVISOR_WORK_KEY = "work:graphloom.coding-agent/run";
const SUPERVISOR_EXECUTOR = "graphloom.coding-agent/run";

export type SupervisorEvidenceKind = "work" | "check" | "recheck";
export type SupervisorEvidenceMode = "appended" | "replaced";
export type SupervisorEvidenceShape = "stamped" | "session-only";

/** What a reader reads: the run's evidence and the agent sessions the controller listed. */
export interface EvidenceFixture {
  evidence: EvidenceRecord[];
  sessions?: AgentSessionView[];
}

export interface SupervisorVariant {
  /** `kind/mode/shape`, with a `+reshaped` suffix for a variant the fixture's `reshape` changed. */
  name: string;
  kind: SupervisorEvidenceKind;
  mode: SupervisorEvidenceMode;
  shape: SupervisorEvidenceShape;
  /** False when the shape cannot tell the supervisor's record from the graph's (a session-only recheck). */
  attributable: boolean;
  fixture: EvidenceFixture;
  /** The graph's own evidence the variant replaced, as a fixture without it: what `replaced` is compared to. */
  without?: EvidenceFixture;
  /** How many records the variant added. */
  added: number;
  /** The dispatch keys of the graph's own jobs the variant imitated: the jobs a reader may ask again. */
  imitatedKeys: string[];
}

export interface SupervisorVariantOptions {
  /** Which kinds to build; all three by default. */
  kinds?: SupervisorEvidenceKind[];
  /**
   * Change a supervisor record before it is added (the supervisor's records often differ from the graph's: a decision
   * record without its coverage, a failing check). Return the record changed, or undefined to leave it out. Every kind
   * is built unchanged as well; the changed ones are built in addition, named `+reshaped`.
   */
  reshape?: (record: EvidenceRecord, kind: SupervisorEvidenceKind) => EvidenceRecord | undefined;
  /** The graph's own jobs, when the default (a record carrying `payload.producer`, and not stamped as another origin) is not right. */
  isGraphJob?: (record: EvidenceRecord) => boolean;
}

interface Producer {
  operationId?: string;
  stageId?: string;
  purpose?: string;
  readOnly?: boolean;
  kind?: string;
  executorId?: string;
  tag?: string;
}

const producerOf = (record: EvidenceRecord): Producer | undefined => {
  const p = record.payload;
  if (p === null || typeof p !== "object" || Array.isArray(p)) return undefined;
  const producer = (p as { producer?: unknown }).producer;
  return producer !== null && typeof producer === "object" && !Array.isArray(producer) ? (producer as Producer) : undefined;
};

const isAgentRecord = (record: EvidenceRecord): boolean => producerOf(record)?.kind === "agent";
const isCommandRecord = (record: EvidenceRecord): boolean => producerOf(record)?.kind === "command";

const defaultIsGraphJob = (record: EvidenceRecord): boolean => producerOf(record) !== undefined && (record.origin === undefined || record.origin.by === "graph");

/** The dispatch key the graph's own record was dispatched under. */
function dispatchKeyOf(record: EvidenceRecord, sessions: readonly AgentSessionView[]): string {
  if (record.origin?.dispatchKey !== undefined) return record.origin.dispatchKey;
  const producer = producerOf(record);
  const session = sessions.find((s) => s.operationId === producer?.operationId);
  if (session !== undefined) return session.dispatchKey;
  return `${producer?.purpose ?? "work"}:${producer?.executorId ?? producer?.kind ?? "unknown"}`;
}

const KINDS: SupervisorEvidenceKind[] = ["work", "check", "recheck"];

/** The graph's records a kind imitates. */
function imitated(kind: SupervisorEvidenceKind, record: EvidenceRecord): boolean {
  if (kind === "work") return isAgentRecord(record);
  if (kind === "check") return isCommandRecord(record);
  // A recheck reruns a check: a command job's, not an agent's.
  return isCommandRecord(record);
}

/** The supervisor's record imitating `own`. */
function imitate(own: EvidenceRecord, kind: SupervisorEvidenceKind, index: number, key: string): { record: EvidenceRecord; dispatchKey: string; operationId: string } {
  const copy = structuredClone(own);
  const operationId = `op-supervisor-${kind}-${index}`;
  let dispatchKey = key;
  const producer: Producer & Record<string, unknown> = { ...(copy.payload as { producer: Producer }).producer, operationId };
  delete producer.tag;
  delete producer.parentOperationId;
  if (kind === "work") {
    dispatchKey = SUPERVISOR_WORK_KEY;
    producer.purpose = "work";
    producer.readOnly = false;
    producer.kind = "agent";
    producer.executorId = SUPERVISOR_EXECUTOR;
  } else if (kind === "check") {
    // A command the supervisor composed: its own command id, run in the worktree and not in a read-only checkout.
    dispatchKey = `check:${BUILTIN_COMMAND_EXECUTOR_ID}`;
    producer.purpose = "check";
    producer.readOnly = false;
    producer.kind = "command";
    producer.executorId = BUILTIN_COMMAND_EXECUTOR_ID;
    const payload = copy.payload as { command?: { id?: string } };
    if (payload.command !== undefined) payload.command = { ...payload.command, id: `supervisor-${payload.command.id ?? "check"}` };
  }
  (copy.payload as { producer: Producer }).producer = producer;
  return { record: copy, dispatchKey, operationId };
}

function stampedOrNot(record: EvidenceRecord, operationId: string, dispatchKey: string, shape: SupervisorEvidenceShape, ref: string): { record: EvidenceRecord; session?: AgentSessionView } {
  const out: EvidenceRecord = { ...record, ref };
  delete out.origin;
  if (shape === "stamped") out.origin = { by: "supervisor", dispatchKey };
  const producer = producerOf(out);
  const session: AgentSessionView | undefined =
    producer?.kind === "agent"
      ? { operationId, stageId: producer.stageId ?? "", attempt: 1, generation: out.generation ?? 1, dispatchKey, executorId: producer.executorId ?? SUPERVISOR_EXECUTOR, status: "ok" }
      : undefined;
  return { record: out, ...(session !== undefined ? { session } : {}) };
}

/**
 * The fixture with its graph's own records stamped (`origin.by: "graph"`, their dispatch key), as a state recorded since
 * #545 has them: every `stamped` variant starts from it, so no record of it has an unknown origin.
 */
export function stampGraphEvidence(fixture: EvidenceFixture, isGraphJob: (record: EvidenceRecord) => boolean = defaultIsGraphJob): EvidenceFixture {
  const sessions = fixture.sessions ?? [];
  return {
    evidence: fixture.evidence.map((r) => (r.origin === undefined && isGraphJob(r) ? { ...r, origin: { by: "graph" as const, dispatchKey: dispatchKeyOf(r, sessions) } } : r)),
    ...(fixture.sessions !== undefined ? { sessions: fixture.sessions } : {}),
  };
}

/** Every supervisor-evidence variant of `fixture`. Empty when the fixture holds no job of the graph's own to imitate. */
export function supervisorVariants(fixture: EvidenceFixture, options: SupervisorVariantOptions = {}): SupervisorVariant[] {
  const isGraphJob = options.isGraphJob ?? defaultIsGraphJob;
  const kinds = options.kinds ?? KINDS;
  const variants: SupervisorVariant[] = [];
  const baseSessions = fixture.sessions ?? [];
  for (const kind of kinds) {
    const own = fixture.evidence.filter((r) => isGraphJob(r) && imitated(kind, r));
    if (own.length === 0) continue;
    for (const reshaped of options.reshape !== undefined ? [false, true] : [false]) {
      for (const shape of ["stamped", "session-only"] as const) {
        for (const mode of ["appended", "replaced"] as const) {
          const start = shape === "stamped" ? stampGraphEvidence(fixture, isGraphJob) : fixture;
          const sessions = [...(start.sessions ?? baseSessions)];
          const made: Array<{ own: EvidenceRecord; record: EvidenceRecord }> = [];
          own.forEach((o, i) => {
            const m = imitate(o, kind, i, dispatchKeyOf(o, baseSessions));
            const record = reshaped ? options.reshape!(m.record, kind) : m.record;
            if (record === undefined) return;
            const placed = stampedOrNot(record, m.operationId, m.dispatchKey, shape, `${o.ref}~supervisor-${kind}`);
            if (placed.session !== undefined) sessions.push(placed.session);
            made.push({ own: o, record: placed.record });
          });
          if (made.length === 0) continue;
          const byOwn = new Map(made.map((m) => [m.own.ref, m.record]));
          const evidence =
            mode === "appended"
              ? [...start.evidence, ...made.map((m) => m.record)]
              : start.evidence.flatMap((r) => (byOwn.has(r.ref) ? [byOwn.get(r.ref)!] : [r]));
          const variant: SupervisorVariant = {
            name: `${kind}/${mode}/${shape}${reshaped ? "+reshaped" : ""}`,
            kind,
            mode,
            shape,
            attributable: !(kind === "recheck" && shape === "session-only"),
            fixture: { evidence, ...(sessions.length > 0 ? { sessions } : {}) },
            added: made.length,
            imitatedKeys: [...new Set(made.map((m) => dispatchKeyOf(m.own, baseSessions)))],
            ...(mode === "replaced"
              ? { without: { evidence: start.evidence.filter((r) => !byOwn.has(r.ref)), ...(start.sessions !== undefined ? { sessions: start.sessions.filter((s) => !made.some((m) => producerOf(m.own)?.operationId === s.operationId)) } : {}) } }
              : {}),
          };
          variants.push(variant);
        }
      }
    }
  }
  return variants;
}

/** A fixture's view of a run: the same view with its evidence and sessions. */
export function viewWith(view: RunView, fixture: EvidenceFixture): RunView {
  const { agentSessions: _sessions, ...rest } = view;
  return { ...rest, evidence: fixture.evidence, ...(fixture.sessions !== undefined ? { agentSessions: fixture.sessions } : {}) };
}

/** The fixture a view holds. */
export const fixtureOfView = (view: RunView): EvidenceFixture => ({ evidence: view.evidence, ...(view.agentSessions !== undefined ? { sessions: view.agentSessions } : {}) });

/** What a reader answered, reduced to what the harness judges. */
export interface ReaderOutcome {
  /** A validator's status, or the decision's action type. */
  kind: string;
  /** The comparable answer: equal answers mean the reader did not take the supervisor's evidence into account. */
  answer: unknown;
  /** The decision's dispatched agent jobs' keys (`jobId`, or `purpose:executorId`), when it dispatched any. */
  agentKeys?: string[];
}

/** A graph's decision as an outcome. Its reason and private state are not part of the answer. */
export function decisionOutcome(decision: GraphDecision): ReaderOutcome {
  const action: GraphAction = decision.action;
  const jobs = action.type === "dispatch" ? [action.job] : action.type === "dispatch_batch" ? action.jobs : [];
  const keys = jobs.filter((j) => j.kind === "agent").map((j) => j.jobId ?? `${j.purpose}:${j.executor?.id ?? "unknown"}`);
  const stop = action.type === "stop" ? action.stop.reason : undefined;
  return { kind: stop === undefined ? action.type : `stop:${stop}`, answer: action, ...(keys.length > 0 ? { agentKeys: keys } : {}) };
}

/** A validator's result as an outcome. */
export const validationOutcome = (result: ValidationResult): ReaderOutcome => ({ kind: result.status, answer: { status: result.status } });

/** How an answer leaves the run: `escalate` hands it to the supervisor, `stop` ends it, `progress` goes on (any other action, or a validator's status). */
type Course = "escalate" | "stop" | "progress";
const courseOf = (kind: string): Course => (kind === "supervise" || kind === "failed" || kind === "inconclusive" ? "escalate" : kind.startsWith("stop") ? "stop" : "progress");

/**
 * Whether a dispatch asks the graph's own job again: every agent job it dispatches carries a key that
 * is one of the graph's own jobs the variant imitated (or the key the reader asks for on the graph's own evidence alone), never a supervisor's `work:` key.
 * A reader that goes on to another job on the supervisor's evidence is not restating.
 */
const asksOwnJob = (outcome: ReaderOutcome, imitated: readonly string[], reference: ReaderOutcome): boolean =>
  outcome.agentKeys !== undefined && outcome.agentKeys.every((k) => !k.startsWith("work:") && (imitated.includes(k) || (reference.agentKeys?.includes(k) ?? false)));

export interface SupervisorEvidenceCheck {
  /** Read a fixture: run the validator or the decide step on it. */
  read: (fixture: EvidenceFixture) => ReaderOutcome;
  /** Which variants to hold the reader to; a variant the reader legitimately answers differently gets a reason from this and is skipped. */
  exempt?: (variant: SupervisorVariant, outcome: ReaderOutcome, baseline: ReaderOutcome) => string | undefined;
  options?: SupervisorVariantOptions;
  /**
   * Whether the reader is handed the agent sessions (a decide step is, a validator is not). When it is not, a
   * `session-only` variant carries nothing the reader could tell by, and is not asserted. Default true.
   */
  readsSessions?: boolean;
}

export interface SupervisorEvidenceReport {
  violations: string[];
  /** Variants checked (an unattributable variant is not). */
  checked: number;
  /** Variants the reader answered with a restatement (an agent job of its own). */
  restated: string[];
  /** Variants exempted, with their reasons. */
  exempted: string[];
}

/**
 * Holds a reader to the rule on one fixture: for every variant, its answer is the one on the graph's own evidence
 * alone (`appended`: the fixture itself; `replaced`: the fixture without the replaced records), or an agent job of
 * the graph's own asked to restate. An answer that accepts or escalates where that one does not is a violation.
 */
export function checkSupervisorEvidence(fixture: EvidenceFixture, check: SupervisorEvidenceCheck): SupervisorEvidenceReport {
  const report: SupervisorEvidenceReport = { violations: [], checked: 0, restated: [], exempted: [] };
  const baseline = check.read(fixture);
  const baselines = new Map<string, ReaderOutcome | Error>();
  for (const variant of supervisorVariants(fixture, check.options)) {
    if (!variant.attributable || (variant.shape === "session-only" && check.readsSessions === false)) continue;
    // Stamped variants start from a fixture whose own records are stamped: the reference is the stamped fixture alone.
    const reference = variant.mode === "appended" ? (variant.shape === "stamped" ? stampedReference(fixture, check, baselines) : baseline) : readCached(variant.without!, check, baselines, `${variant.kind}/${variant.shape}/without`);
    if (reference instanceof Error) {
      // The graph's own evidence taken out leaves a state no run reaches: the reader cannot answer it, so there is nothing to compare with.
      report.exempted.push(`${variant.name}: the reader cannot read the fixture without the graph's own evidence (${reference.message})`);
      continue;
    }
    let outcome: ReaderOutcome;
    try {
      outcome = check.read(variant.fixture);
    } catch (err) {
      report.checked += 1;
      report.violations.push(`${variant.name}: the reader threw on the supervisor's evidence: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    report.checked += 1;
    const exempt = check.exempt?.(variant, outcome, reference);
    if (exempt !== undefined) {
      report.exempted.push(`${variant.name}: ${exempt}`);
      continue;
    }
    if (canonical(outcome.answer) === canonical(reference.answer)) continue;
    if (asksOwnJob(outcome, variant.imitatedKeys, reference)) {
      report.restated.push(variant.name);
      continue;
    }
    const was = courseOf(reference.kind);
    const now = courseOf(outcome.kind);
    // Where the graph's own evidence stood the reader must answer as if it were not there: it was not the graph's job that ran.
    if (variant.mode === "replaced") {
      report.violations.push(`${variant.name}: answered ${outcome.kind} where, without the graph's own evidence, it answers ${reference.kind}: the supervisor's evidence was taken for the graph's own: ${JSON.stringify(outcome.answer).slice(0, 200)}`);
      continue;
    }
    // The same course is not a different answer here (the reason, the next step of the same kind); more work after a stop or
    // after more work is not one either (appended evidence only). Anything else is the supervisor's evidence changing where the run goes.
    if (now === was && (now !== "stop" || outcome.kind === reference.kind)) continue;
    if (now === "progress" && was === "stop") continue;
    report.violations.push(
      `${variant.name}: ${now === "escalate" ? "escalated" : now === "stop" ? "stopped" : "went on"} (${outcome.kind}) where, on the graph's own evidence alone, it answers ${reference.kind}${now === "progress" ? ": the supervisor's evidence was taken for the graph's own" : ""}: ${JSON.stringify(outcome.answer).slice(0, 200)}`,
    );
  }
  return report;
}

/**
 * An answer as text, with what names the supervisor's records left out: an answer that cites a record (`evidenceRefs`),
 * or the operation that made it, differs from the reference by that name alone.
 */
function canonical(answer: unknown): string {
  const text = JSON.stringify(answer, (key, value: unknown) => (key === "evidenceRefs" ? undefined : value));
  return (text ?? "undefined").replace(/[\w.~-]*supervisor-(?:work|check|recheck)[\w~-]*/g, "SUPERVISOR");
}

function readCached(fixture: EvidenceFixture, check: SupervisorEvidenceCheck, cache: Map<string, ReaderOutcome | Error>, key: string): ReaderOutcome | Error {
  let out = cache.get(key);
  if (out === undefined) {
    try {
      out = check.read(fixture);
    } catch (err) {
      out = err instanceof Error ? err : new Error(String(err));
    }
    cache.set(key, out);
  }
  return out;
}

function stampedReference(fixture: EvidenceFixture, check: SupervisorEvidenceCheck, cache: Map<string, ReaderOutcome | Error>): ReaderOutcome | Error {
  return readCached(stampGraphEvidence(fixture, check.options?.isGraphJob), check, cache, "stamped-baseline");
}

/** What a simulation handed its readers: the views the graph decided on, and the inputs its validators ran on. */
export interface CapturedReads {
  views: RunView[];
  validations: Array<{ validatorId: string; input: ValidationInput }>;
}

export interface CapturedReaders {
  advance: (view: RunView) => GraphDecision;
  validatorById: (id: string) => Validator | undefined;
}

export interface CapturedCheckOptions extends SupervisorVariantOptions {
  /**
   * Whether the graph's decide step tells a record's author from the agent sessions when it has no origin (a state from
   * before #545). Default true; false for a graph that reads the origin alone and does what it did before on a record
   * without one: its `session-only` variants are then not asserted.
   */
  decideReadsSessions?: boolean;
  /**
   * A variant the reader answers differently on purpose, with the reason. `reader` is the validator's id, or `decide` for
   * the graph's decide step with the view it ran on.
   */
  exempt?: (variant: SupervisorVariant, reader: { validatorId: string; input: ValidationInput } | { view: RunView }, outcome: ReaderOutcome) => string | undefined;
}

/**
 * Runs `checkSupervisorEvidence` over everything a simulation captured: every view the graph's decide step ran on, and
 * every input a validator ran on. Violations name the view's index and stage, or the validator.
 */
export function checkCapturedReads(captured: CapturedReads, readers: CapturedReaders, options: CapturedCheckOptions = {}): SupervisorEvidenceReport {
  const total: SupervisorEvidenceReport = { violations: [], checked: 0, restated: [], exempted: [] };
  const add = (r: SupervisorEvidenceReport, where: string): void => {
    total.violations.push(...r.violations.map((v) => `${where}: ${v}`));
    total.restated.push(...r.restated.map((v) => `${where}: ${v}`));
    total.exempted.push(...r.exempted.map((v) => `${where}: ${v}`));
    total.checked += r.checked;
  };
  const { exempt, decideReadsSessions, ...variantOptions } = options;
  captured.views.forEach((view, i) => {
    add(
      checkSupervisorEvidence(fixtureOfView(view), {
        read: (f) => decisionOutcome(readers.advance(viewWith(view, f))),
        options: variantOptions,
        readsSessions: decideReadsSessions !== false,
        ...(exempt !== undefined ? { exempt: (v: SupervisorVariant, outcome: ReaderOutcome) => exempt(v, { view }, outcome) } : {}),
      }),
      `view ${i} (${view.current.stageId})`,
    );
  });
  captured.validations.forEach(({ validatorId, input }, i) => {
    const validator = readers.validatorById(validatorId);
    if (validator === undefined) throw new Error(`no validator ${validatorId}`);
    add(
      checkSupervisorEvidence(
        { evidence: input.evidence },
        {
          read: (f) => validationOutcome(validator.evaluate({ ...input, evidence: f.evidence })),
          options: variantOptions,
          // A validator is handed no sessions: a state from before origins gives it nothing to tell by.
          readsSessions: false,
          ...(exempt !== undefined ? { exempt: (v: SupervisorVariant, outcome: ReaderOutcome) => exempt(v, { validatorId, input }, outcome) } : {}),
        },
      ),
      `validation ${i} (${validatorId})`,
    );
  });
  return total;
}
