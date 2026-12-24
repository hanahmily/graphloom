// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type {
  CaseFile,
  CaseFinding,
  CaseFindingOutcome,
  CheckoutSpec,
  EntryOffer,
  EvidenceRecord,
  GraphDecision,
  Receipt,
  RepairTarget,
  RunView,
} from "@graphloom/sdk";
import { MAX_EPISODE_RECORDS, type SupervisorEpisodeRecord } from "./episode.js";
import type { HarnessUsage } from "./harness.js";
import type { InvestigationStep } from "./investigation.js";
import type { ProviderFailureClass } from "./provider-failure.js";

/** Why the controller entered recovery for this episode. */
export interface RecoveryTrigger {
  code:
    | "supervise"
    | "plugin_crash"
    | "plugin_timeout"
    | "plugin_malformed"
    /** The graph acted for a node no declared edge reaches and the task grants source repair (docs/design-graph-topology.md §4.3.1). */
    | "plugin_inadmissible"
    | "executor_failed"
    | "stalled"
    | "correction_limit"
    | "environment_changed"
    | "contract_violation"
    | "quota_partial"
    | "recovery_budget_reached"
    /** A supervisor-only node's side visit settled (docs/design-graph-topology.md §5.2). */
    | "supervisor_node_settled"
    /** The operator answered the question a supervisor stop asked (docs/design-typescript-core.md §19). */
    | "operator_answer"
    | "unhandled";
  message: string;
  /** Recorded evidence the escalation cites, such as the failing validation's inputs. */
  evidenceRefs?: string[];
  /**
   * The supervisor-only nodes the graph's handover offers (a `supervise`
   * trigger only; docs/design-graph-topology.md §5.6): each with the graph's
   * reason, and whether it must be entered before the run may stop.
   */
  offers?: EntryOffer[];
}

export interface SupervisorInput {
  runId: string;
  episodeId: string;
  trigger: RecoveryTrigger;
  view: RunView;
  /**
   * The pinned graph's nodes, for a graph that declares edges; with
   * `view.topology` they are the prompt's topology section. Absent for an
   * implicit chain, whose nodes are its stages in order.
   */
  nodes?: SupervisorNodeView[];
  /** What the controller settled for the supervisor's previous proposal in this run. */
  lastSettlement?: SupervisorSettlement;
  /** Provider calls this turn may spend; a turn beyond it is aborted before its request. */
  maxProviderCalls?: number;
  /**
   * Milliseconds of the run's wait budget this turn may spend waiting out a
   * provider quota reset. Omitted means no wait is allowed. Waits spent are
   * reported through `drainRemedies` for the controller to charge.
   */
  maxWaitMs?: number;
  /**
   * The live part of the controller's case file: facts and refutations whose
   * candidate digest and active plugin version still hold, the controller's
   * settled attempts, and open questions. It is the supervisor's only memory
   * of earlier episodes; each episode starts a fresh model session.
   */
  caseFile?: CaseFile;
  /**
   * Submit a finding to the case file. The controller keeps a fact or a
   * refutation only when every evidence ref it cites exists, and says why
   * otherwise. Does not end the turn.
   */
  recordFinding?: (finding: CaseFinding) => Promise<CaseFindingOutcome>;
  /**
   * Read-only access to the run's evidence, receipts and candidate, and
   * dry-run probes of controller checks. None of it changes the run.
   */
  inspect?: SupervisorInspection;
  /** Aborted when the run stops; the session aborts its request and settles idle. */
  signal?: AbortSignal;
  /**
   * The controller's admission, offered for this turn: state facts that narrow
   * the action tools, and a pre-admission check. A supervisor that uses it
   * returns an inadmissible proposal to the model within the same decide().
   */
  admission?: SupervisorAdmission;
  /**
   * Set when the controller re-asks within the same turn because the previous
   * proposal was inadmissible (for supervisors that did not run the check
   * themselves). Nothing in the run changed since that proposal.
   */
  rejection?: SupervisorRejection;
  /**
   * Investigation steps this episode's records already hold, numbered before
   * this supervisor process took the episode up (a restart mid-episode). The
   * host numbers its own steps after them, so an `inv-<n>` id is never reused
   * within an episode.
   */
  priorInvestigationSteps?: number;
}

/** Narrows `list_evidence`; every field given must match. */
export interface EvidenceFilter {
  /** The stage whose job produced the record. */
  stageId?: string;
  kind?: EvidenceRecord["kind"];
  generation?: number;
  candidateDigest?: string;
}

/** What a probe found. The probe ran the controller's real check on a copy of state; nothing was persisted. */
export interface ProbeResult {
  /** Cite this on a proposal; valid only in the episode that ran it. */
  probeId: string;
  /** Whether the checked action would be admitted (or, for a checkout, would apply). */
  accepted: boolean;
  /** Why not, or what was found. */
  reason: string;
  /** State revision the probe read; a probe never changes it. */
  stateRevision: number;
  /** `check_validate` only: whether a validator ran, and each requirement's outcome. */
  evaluated?: boolean;
  requirements?: Array<{ requirementId: string; status: "passed" | "failed" | "inconclusive" | "not_evaluated"; reason: string }>;
}

/**
 * The controller's evidence and probe surface for one recovery turn. Generic:
 * it reads recorded evidence by ref, kind, stage and generation and never
 * interprets a payload. A probe that cannot run says why in `reason`.
 */
export interface SupervisorInspection {
  getEvidence(ref: string): EvidenceRecord | undefined;
  listEvidence(filter: EvidenceFilter): EvidenceRecord[];
  listReceipts(): Receipt[];
  /** The candidate workspace file at `path`, or why it cannot be read. */
  readCandidate(path: string, signal?: AbortSignal): Promise<{ text: string } | { error: string }>;
  /** The workspace candidate as a unified diff against the pinned base. */
  diffCandidate(signal?: AbortSignal): Promise<{ diff: string } | { error: string }>;
  /** `signal` is the tool call's; a probe also stops when the run does. */
  checkValidate(spec: { stageId: string; requirementIds?: string[] }, signal?: AbortSignal): Promise<ProbeResult>;
  checkActivation(artifactId: string, signal?: AbortSignal): Promise<ProbeResult>;
  checkCheckout(spec: CheckoutSpec, signal?: AbortSignal): Promise<ProbeResult>;
  /**
   * A page of a file the evidence record `ref` cites in an `artifacts` object
   * (a check's kept logs, a diagnostic job's full output), by byte `offset`
   * and `limit`; only cited files under the run's state directory. Absent
   * where the controller offers no such read.
   */
  readArtifact?(spec: { ref: string; path: string; offset?: number; limit?: number }, signal?: AbortSignal): Promise<ArtifactPage | { error: string }>;
}

/** One page of a cited artifact file (`SupervisorInspection.readArtifact`). */
export interface ArtifactPage {
  ref: string;
  path: string;
  offset: number;
  nextOffset: number;
  size: number;
  eof: boolean;
  text: string;
}

/** What the controller can tell a supervisor before admission, so tools that cannot hold are not offered. */
export interface AdmissionFacts {
  /** False outside recovery: `return` cannot be admitted. */
  inRecovery: boolean;
  /** False when no qualified repair can be admitted (no repair hooks, grants, or corrections). */
  canQualify: boolean;
  /** Candidates whose status is `qualified`; `activate_repair` needs one. */
  qualifiedArtifactIds: string[];
  /**
   * The supervisor-only nodes `enter` would admit now: in recovery, with no
   * side visit open, each with visits left (docs/design-graph-topology.md
   * §10). Absent for a graph without supervisor-only nodes; `enter` is
   * offered only when it lists one.
   */
  canEnter?: string[];
  /**
   * The out-edge targets of the open side visit's node: the only nodes a
   * `reenter` may name while it is open (leaving it). Absent when no side
   * visit is open.
   */
  exits?: string[];
}

/**
 * A node of the run's pinned graph as the supervisor sees it: the
 * definition's node with its entry, and for a supervisor-only node its visit
 * cap and the visits it has left (docs/design-graph-topology.md §10).
 */
export interface SupervisorNodeView {
  id: string;
  name: string;
  /** `graph`: reached along edges; `supervisor`: only the supervisor enters it (`enter`). */
  entry: "graph" | "supervisor";
  /** Supervisor-only: most visits in a run. */
  maxVisits?: number;
  /** Supervisor-only: visits not yet used. */
  visitsLeft?: number;
}

/** An inadmissible proposal, as the controller reports it: the failed precondition and the current value. */
export interface SupervisorRejection {
  action: string;
  reason: string;
  /** Inadmissible proposals still allowed this turn before the controller applies its safe default. */
  remaining: number;
}

/**
 * Pre-admission check. Returns undefined when the proposal would be admitted,
 * otherwise the rejection; `remaining: 0` means the turn is over and the
 * controller applies the trigger's safe default.
 */
export type AdmissionCheck = (decision: GraphDecision) => Promise<SupervisorRejection | undefined>;

export interface SupervisorAdmission {
  facts: AdmissionFacts;
  /**
   * Provider calls others (an independent reviewer) have spent against the
   * input's `maxProviderCalls` so far this turn; read live, so a running
   * prompt's cap shrinks as they are spent.
   */
  reservedProviderCalls?(): number;
  check: AdmissionCheck;
  /**
   * Charge a rejection the supervisor found itself (malformed spec, bad
   * write scope or continuation, escaping observe path, repeated proposal)
   * against the same per-turn allowance `check` uses; the controller owns
   * the count, and charges each rejection to the run's durable decisions
   * budget before it resolves. Returns the counted rejection.
   */
  refuse(action: string, reason: string): Promise<SupervisorRejection>;
  /** The supervisor read `{"item": …}` array encodings in a dispatch's input as arrays at these paths; recorded with the episode. */
  normalized?(paths: string[]): void;
}

/** The controller's outcome for a supervisor proposal, reported on the next turn. */
export interface SupervisorSettlement {
  action: string;
  reason: string;
  /** Concise facts: job results, receipts, candidate status, stage, run status. */
  facts: string[];
}

/**
 * A deterministic remedy the supervisor host applied to a failed provider
 * turn without asking the model what to do: wait out a quota reset and retry,
 * back off and retry (at most three times) after a transient provider error,
 * compact and retry after an overflow, retry once in a fresh session after a
 * prompt timed out, resend the identical prompt (at most twice) after a reply
 * the provider cut off, or, for an empty or malformed reply, re-ask once, then
 * retry in a fresh session, then retry once on the next configured model.
 */
export interface SupervisorRemedy {
  at: string;
  failureClass: ProviderFailureClass;
  remedy:
    | "wait_and_retry"
    | "backoff_and_retry"
    | "compact_and_retry"
    | "resend_interrupted"
    | "reask"
    | "fresh_session_retry"
    | "model_retry";
  /** The model a `model_retry` ran the turn's next attempt on (this turn only; the binding is unchanged). */
  model?: ModelRef;
  /** The provider's message (or what the reply lacked), bounded. */
  message: string;
  /** Wall-clock milliseconds spent waiting; charged to the run's waitMs. */
  waitedMs?: number;
  /**
   * What a wait followed: the provider's stated reset or retry time, the
   * operator's `quotaRetryMs` fallback, or the host's exponential backoff
   * for a transient error.
   */
  waitBasis?: "provider" | "operator" | "backoff";
}

export interface ModelRef {
  provider: string;
  modelId: string;
}

/** Ask the controller to switch the supervisor's model before its next turn. */
export interface ModelSwitchRequest extends ModelRef {
  type: "switch_model";
  reason: string;
}

/** A supervisor turn yields a graph decision, or a request to change its own model. */
export type SupervisorProposal = GraphDecision | ModelSwitchRequest;

export function isModelSwitchRequest(value: unknown): value is ModelSwitchRequest {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    v.type === "switch_model" &&
    typeof v.provider === "string" &&
    typeof v.modelId === "string" &&
    typeof v.reason === "string"
  );
}

/**
 * Run-wide recovery decision source.
 * Implementations may be scripted (CI) or Pi-backed (live).
 * One logical supervisor identity is reused for every repair round in a run;
 * a Pi-backed one opens a fresh model session per recovery episode.
 */
export interface Supervisor {
  decide(input: SupervisorInput): Promise<SupervisorProposal>;
  /**
   * Switch the session's model. The controller journals the intent durably
   * before calling this and commits it after; only configured models succeed.
   */
  switchModel?(request: ModelRef & { reason: string }): Promise<void>;
  close?(): Promise<void>;
  /**
   * Optional: settle provider/model calls spent during the last decide turn(s).
   * Controller deducts from agentInvocations when present.
   */
  drainProviderCalls?(): number;
  /**
   * Optional: provider calls a running prompt has started but not yet settled
   * through `drainProviderCalls`. Non-destructive; the controller reserves them.
   */
  outstandingProviderCalls?(): number;
  /**
   * Optional: deterministic remedies the host applied to failed provider
   * turns since the last drain (waits, compactions, re-asks). The controller
   * records them for the operator and charges their waits to `waitMs`.
   */
  drainRemedies?(): SupervisorRemedy[];
  /**
   * Optional: the investigation steps (`inv-<n>`) the harness observed since
   * the last drain, for the decide() call's episode record. A Pi supervisor,
   * whose inspection the controller records itself, returns none.
   */
  drainInvestigation?(): InvestigationStep[];
  /**
   * Optional: the token usage the harness reported for the prompts since the
   * last drain, summed, for the decide() call's episode record; undefined
   * when it reported none (Pi). Recorded, never charged.
   */
  drainUsage?(): HarnessUsage | undefined;
  /**
   * Optional: every investigation step of the current episode, drained or
   * not (non-destructive). The controller accepts these ids as citations
   * while the turn is still running, before its episode record exists.
   */
  investigationSteps?(): InvestigationStep[];
  /**
   * Stable session id for this run's supervisor (Pi session id or scripted stand-in).
   * Required for qualified repair so every patch round binds to the same session.
   */
  sessionId?: string;
  /**
   * Set by a supervisor that can read evidence and run probes (`input.inspect`):
   * the controller then refuses its `stop`, `reenter` and validator- or
   * executor-blaming `qualify_repair` unless they cite evidence or a probe from
   * the episode. A scripted supervisor, which cannot look, is not held to it.
   */
  requiresCitedEvidence?: boolean;
  /**
   * Grant Pi coding tools scoped to an admitted repair candidate tree.
   * Must not change session identity; revoke after the qualification episode.
   */
  grantCandidateCoding?(candidateRoot: string): Promise<void>;
  revokeCandidateCoding?(): Promise<void>;
  /**
   * Author a qualified repair in the currently granted candidate tree using this
   * same session. Returns a concise user-facing summary, not private reasoning.
   * Provider calls spent here settle through `drainProviderCalls`.
   */
  patchCandidate?(args: CandidatePatchRequest): Promise<{ summary: string }>;
}

export interface CandidatePatchRequest {
  candidateRoot: string;
  target: RepairTarget;
  reason: string;
  /**
   * The independent reviewer's own reason from rejecting the previous round's
   * patch in this same qualification, present from the second round on: fix
   * these specific issues, keeping what the reviewer did not object to.
   */
  reviewFeedback?: string;
  /** Provider calls the controller reserved for this patch; stop before exceeding it. */
  maxProviderCalls?: number;
  /** Aborted when the run stops. */
  signal?: AbortSignal;
}

export type ScriptedRecoveryStep =
  | SupervisorProposal
  | ((input: SupervisorInput, index: number) => SupervisorProposal | Promise<SupervisorProposal>);

export interface ScriptedSupervisorOptions {
  decisions: ScriptedRecoveryStep[];
  /**
   * The index of the first decision to answer (default 0). A resumed run
   * passes `scriptedDecisionsConsumed` of its recorded episodes, so it
   * continues the script where the run left it instead of replaying it.
   */
  start?: number;
  /** Stable id reused across every repair round (default: scripted-supervisor). */
  sessionId?: string;
  /** Canned candidate patch; requires an active candidate coding grant. */
  patch?: (args: CandidatePatchRequest) => Promise<{ summary: string }>;
  /** Canned model switch; omitted means the supervisor cannot switch. */
  switchModel?: (request: ModelRef & { reason: string }) => Promise<void>;
}

/** The start of the error a scripted supervisor throws when its decisions run out (it consumed no decision). */
export const SCRIPTED_SUPERVISOR_EXHAUSTED = "scripted supervisor exhausted";

/**
 * How many of a scripted supervisor's decisions a run has consumed, from the
 * run's recorded episodes: the controller records one episode record per
 * decide() call, however it ended, and every call consumed one decision
 * except one that found the script exhausted. Derived from durable state, so
 * a resumed rehearsal answers from the next unconsumed decision rather than
 * from the first. Throws when the records are at their cap
 * (`MAX_EPISODE_RECORDS`): older calls may have been dropped, so the position
 * cannot be known.
 */
export function scriptedDecisionsConsumed(records: readonly SupervisorEpisodeRecord[] | undefined): number {
  const all = records ?? [];
  if (all.length >= MAX_EPISODE_RECORDS) {
    throw new Error(`the run kept only its newest ${MAX_EPISODE_RECORDS} supervisor episode records, so the scripted supervisor's next decision cannot be derived`);
  }
  return all.filter((r) => !(r.proposal === undefined && r.error?.startsWith(SCRIPTED_SUPERVISOR_EXHAUSTED) === true)).length;
}

/** Canned recovery decisions for controller tests (no live LLM). */
export function createScriptedSupervisor(
  options: ScriptedSupervisorOptions,
): Supervisor {
  let index = options.start ?? 0;
  const { decisions } = options;
  const sessionId = options.sessionId ?? "scripted-supervisor";
  let codingRoot: string | undefined;
  return {
    sessionId,
    async decide(input: SupervisorInput): Promise<SupervisorProposal> {
      if (index >= decisions.length) {
        throw new Error(
          `${SCRIPTED_SUPERVISOR_EXHAUSTED}: decide called ${index + 1} times, only ${decisions.length} scripted`,
        );
      }
      const step = decisions[index];
      if (step === undefined) {
        throw new Error(`scripted supervisor missing step at index ${index}`);
      }
      const current = index;
      index += 1;
      if (typeof step === "function") {
        return step(input, current);
      }
      return structuredClone(step);
    },
    drainProviderCalls() {
      return 0;
    },
    async grantCandidateCoding(candidateRoot: string) {
      codingRoot = candidateRoot;
    },
    async revokeCandidateCoding() {
      codingRoot = undefined;
    },
    ...(options.patch !== undefined
      ? {
          async patchCandidate(args: CandidatePatchRequest) {
            assertGrantedRoot(codingRoot, args.candidateRoot);
            return options.patch!(args);
          },
        }
      : {}),
    ...(options.switchModel !== undefined ? { switchModel: options.switchModel } : {}),
    /** Test helper: last granted candidate root (undefined when revoked). */
    getCandidateCodingRoot() {
      return codingRoot;
    },
  } as Supervisor & { getCandidateCodingRoot(): string | undefined };
}

/** A patch may only run on the candidate root the controller just granted. */
export function assertGrantedRoot(granted: string | undefined, candidateRoot: string): void {
  if (granted === undefined) {
    throw new Error("patchCandidate requires an active candidate coding grant");
  }
  if (granted !== candidateRoot) {
    throw new Error(`patchCandidate root ${candidateRoot} != granted ${granted}`);
  }
}
