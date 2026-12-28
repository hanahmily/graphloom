// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { AgentSessionView, CaseFile, EvidenceRecord, GraphAction, StageAttempt } from "@graphloom/sdk";
import { BUILTIN_DIAGNOSE_EXECUTOR_ID } from "@graphloom/sdk";
import { parseSupervisorDecision } from "./decision.js";
import {
  type HarnessSession,
  type HarnessUsage,
  type ModelSwitchRecord,
  type SupervisorBinding,
  type SupervisorHarness,
  type SupervisorHost,
  type SupervisorModelRef,
} from "./harness.js";
import { investigationLines, type InvestigationStep } from "./investigation.js";
import { normalizeProposalInput } from "./item-arrays.js";
import { isSupervisorProviderError, SupervisorProviderError, type ProviderFailure } from "./provider-failure.js";
import { MAX_INSPECT_ROUNDS, parseSupervisorReply, type InspectRequest } from "./reply.js";
import {
  continuationRefusal,
  createAdmissionTools,
  escapingObservePath,
  INSPECTION_TOOL_NAMES,
  offeredActions,
  rejectionText,
  supervisorProposalKey,
  writeScopeRefusal,
  jobShapeRefusal,
  DISPATCH_JOB_SHAPE,
  type GraphLoomSupervisorAction,
} from "./tools.js";
import {
  assertGrantedRoot,
  type CandidatePatchRequest,
  type SupervisorInput,
  type SupervisorProposal,
  type SupervisorRemedy,
} from "./types.js";

export type { ModelSwitchRecord, SupervisorBinding, SupervisorModelRef } from "./harness.js";

/**
 * How the agent hands GraphLoom its decision: `tools` calls GraphLoom's
 * admission tools (JSON reply as fallback); `reply` returns one JSON object
 * in its final message (design-supervisor-harnesses.md §4.2).
 */
export type DecisionProtocol = "tools" | "reply";

export interface CreateSupervisorHostOptions {
  /** The harness behind every episode session; its name is recorded in the binding. */
  harness: SupervisorHarness;
  /** The first episode's session; it may not have been prompted yet. */
  session: HarnessSession;
  /**
   * The logical supervisor identity, stable across episode sessions and
   * restarts. Default: the first session's id.
   */
  logicalSessionId?: string;
  /** Models the operator has configured; switches outside this set are rejected. */
  configuredModels?: SupervisorModelRef[];
  /** Rehydrate journal when restoring a durable binding. */
  initialSwitchJournal?: ModelSwitchRecord[];
  /** Timeout for one candidate patch episode, which may span many tool turns. Default 600_000. */
  patchTimeoutMs?: number;
  /**
   * Operator fallback: how long to wait before retrying a quota error whose
   * message states no reset time. Omitted means such an error stops the run.
   * Still bounded by the turn's `maxWaitMs` and the per-turn wait limit.
   */
  quotaRetryMs?: number;
  /**
   * First backoff before retrying a transient provider error (5xx, overloaded,
   * "please retry"); each further retry in the turn doubles it. Default 2_000
   * (2s, 4s, 8s). A retry time the provider states replaces the backoff.
   */
  transientRetryBaseMs?: number;
  /**
   * Hold this supervisor's `stop`, `reenter` and validator- or executor-blaming
   * repairs to citing evidence or an episode probe (default true). Turn it off
   * only for a session that cannot call tools and so cannot probe or list evidence.
   */
  requireCitedEvidence?: boolean;
}

const MAX_PATCH_SUMMARY_CHARS = 2_000;
/** Quota waits one decision turn may take before the failure stops the run. */
const MAX_QUOTA_WAITS = 3;
/** Transient-error retries one decision turn may make before the failure stops the run. */
const MAX_TRANSIENT_RETRIES = 3;
const DEFAULT_TRANSIENT_RETRY_BASE_MS = 2_000;
/** Upper bound of one compaction's provider requests (mirrors pi-session.ts). */
const COMPACTION_PROVIDER_CALLS = 2;
/** A compaction plus at least one retried turn. */
const COMPACT_AND_RETRY_CALLS = COMPACTION_PROVIDER_CALLS + 1;
/** Identical resends of an interrupted reply one decision turn may make before the slip remedies apply. */
const MAX_INTERRUPTED_RESENDS = 2;

function abortableSleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (!(ms > 0) || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * The harness-neutral recovery supervisor (design-supervisor-harnesses.md
 * §4.1): one logical supervisor with a fresh harness session per recovery
 * episode, one decision per turn (an admission tool call, or a JSON reply on a
 * harness without tool calling), explicit model switching, and provider-call
 * accounting for controller budgets.
 */
export function createSupervisorHost(options: CreateSupervisorHostOptions): SupervisorHost {
  const { harness } = options;
  const { capabilities } = harness;
  const protocol: DecisionProtocol = capabilities.toolCalling ? "tools" : "reply";
  type OpenSession = (model: SupervisorModelRef) => Promise<HarnessSession>;
  const openSession: OpenSession | undefined =
    harness.openSession !== undefined ? (model) => harness.openSession!({ model, role: "decide" }) : undefined;
  let session = options.session;
  /** The episode the current session belongs to, once it has been prompted for one. */
  let sessionEpisode: string | undefined;
  const logicalSessionId = options.logicalSessionId ?? session.sessionId;
  const configured = options.configuredModels ?? [
    { provider: session.provider, modelId: session.modelId },
  ];
  const switchJournal: ModelSwitchRecord[] = [
    ...(options.initialSwitchJournal ?? []).map((r) => ({ ...r })),
  ];
  // Settlement counter: the controller drains it to charge the run budget.
  let providerCalls = 0;
  // Cumulative per-decision usage is tracked independently of the drainable
  // settlement counter, so a mid-decide drain never restores a turn's allowance.
  let totalProviderCalls = 0;
  let closed = false;
  let codingRoot: string | undefined;
  const patchTimeoutMs = options.patchTimeoutMs ?? 600_000;
  const quotaRetryMs =
    options.quotaRetryMs !== undefined && Number.isFinite(options.quotaRetryMs) && options.quotaRetryMs > 0
      ? Math.ceil(options.quotaRetryMs)
      : undefined;
  const transientRetryBaseMs =
    options.transientRetryBaseMs !== undefined && Number.isFinite(options.transientRetryBaseMs) && options.transientRetryBaseMs >= 0
      ? Math.ceil(options.transientRetryBaseMs)
      : DEFAULT_TRANSIENT_RETRY_BASE_MS;

  /**
   * Settle the model calls of one prompt: the turns that actually started, so
   * a prompt aborted before its first provider request costs nothing. A session
   * that cannot count turns is charged one call per prompt.
   */
  function settleTurns(): number {
    const n = session.drainTurnCount !== undefined ? session.drainTurnCount() : 1;
    providerCalls += n;
    totalProviderCalls += n;
    return n;
  }

  let remedies: SupervisorRemedy[] = [];

  /**
   * Investigation steps of the current episode, renumbered `inv-<n>` in the
   * order the host saw them, so ids stay unique across the episode's sessions.
   */
  let episodeSteps: InvestigationStep[] = [];
  /** Steps of this episode numbered before this host took it up (a restart mid-episode). */
  let stepBase = 0;
  /** Steps not yet drained by the controller for its episode record. */
  let undrainedSteps: InvestigationStep[] = [];
  /** How many of each session's own steps the host has taken. */
  const stepsSeen = new WeakMap<HarnessSession, number>();
  /** Lines for the next prompt: what became of the findings a reply carried. */
  let pendingNotes: string[] = [];
  /** The session has no chat of this episode yet (a switch opened it): its next prompt must be a full one. */
  let needsOpening = false;

  /** Take the steps the session recorded since the host last looked. */
  /** Usage of decide prompts not yet drained into an episode record (patch turns are not a decide call's). */
  let undrainedUsage: HarnessUsage | undefined;
  function collectUsage(): void {
    const u = session.lastUsage?.();
    if (u === undefined) return;
    const sum = { ...(undrainedUsage ?? {}) };
    for (const key of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "costUsd"] as const) {
      const v = u[key];
      if (typeof v === "number" && Number.isFinite(v)) sum[key] = (sum[key] ?? 0) + v;
    }
    undrainedUsage = sum;
  }

  function collectSteps(): void {
    const all = session.investigation?.() ?? [];
    const seen = stepsSeen.get(session) ?? 0;
    if (all.length <= seen) return;
    stepsSeen.set(session, all.length);
    for (const step of all.slice(seen)) {
      const renumbered = { ...step, id: `inv-${stepBase + episodeSteps.length + 1}` };
      episodeSteps.push(renumbered);
      undrainedSteps.push(renumbered);
    }
  }

  const binding: SupervisorBinding = {
    sessionId: logicalSessionId,
    sessionFile: session.sessionFile,
    provider: session.provider,
    modelId: session.modelId,
    switchJournal,
    configuredModels: configured.map((m) => ({ ...m })),
    harness: harness.name,
  };

  function syncBindingModel(): void {
    binding.provider = session.provider;
    binding.modelId = session.modelId;
    binding.sessionFile = session.sessionFile;
  }

  /**
   * Give `episodeId` its own session: the first episode keeps the session it
   * was created with; a later one opens a fresh session on the current model,
   * so no chat from an earlier episode (or an earlier process) reaches it.
   */
  async function enterEpisode(episodeId: string, priorSteps: number | undefined): Promise<void> {
    if (sessionEpisode === episodeId) return;
    if (sessionEpisode !== undefined && openSession !== undefined) await replaceSession(openSession);
    if (sessionEpisode !== undefined) {
      episodeSteps = [];
      pendingNotes = [];
      needsOpening = false;
    }
    stepBase = priorSteps !== undefined && Number.isSafeInteger(priorSteps) && priorSteps > 0 ? priorSteps : 0;
    sessionEpisode = episodeId;
  }

  /**
   * The episode session a turn set aside while one of its attempts runs on
   * another configured model (the last remedy for an empty or malformed
   * reply). Set only inside one decide(); the binding keeps the bound model.
   */
  let boundSession: HarnessSession | undefined;

  /**
   * Swap in a new session on `model` (default: the current session's model),
   * keeping any candidate coding grant, and close the old one.
   */
  async function replaceSession(open: OpenSession, model?: SupervisorModelRef): Promise<void> {
    const current = model ?? { provider: session.provider, modelId: session.modelId };
    const next = await open(findConfigured(configured, current) ?? current);
    if (codingRoot !== undefined) await next.grantCandidateCoding?.(codingRoot);
    collectSteps();
    const previous = session;
    session = next;
    if (boundSession === undefined) syncBindingModel();
    await previous.close().catch(() => undefined);
  }

  /** Run the rest of this turn on `model`, in its own session, setting the bound session aside. */
  async function enterTransientModel(open: OpenSession, model: SupervisorModelRef): Promise<void> {
    const next = await open(model);
    if (codingRoot !== undefined) await next.grantCandidateCoding?.(codingRoot);
    collectSteps();
    if (boundSession === undefined) boundSession = session;
    else await session.close().catch(() => undefined);
    session = next;
  }

  /** Back to the bound session once the turn that set it aside is over. */
  async function leaveTransientModel(): Promise<void> {
    if (boundSession === undefined) return;
    collectSteps();
    const transient = session;
    session = boundSession;
    boundSession = undefined;
    syncBindingModel();
    await transient.close().catch(() => undefined);
  }

  /** One decision turn, on the episode's session (see decide). */
  async function decideTurn(input: SupervisorInput): Promise<SupervisorProposal> {
    const toolsFor = () =>
      createAdmissionTools(
        configured,
        input.view.agentSessions ?? [],
        input.view.generation,
        input.trigger.code,
        input.view.escalation?.repeatedProposals,
        input.admission,
        input.recordFinding,
        input.inspect,
        input.view.executors,
      );
    const totalBefore = totalProviderCalls;
    // Every prompt of this turn shares the controller's one allowance:
    // re-asks, rejection re-asks, provider-failure retries and compaction.
    const remainingCalls = () =>
      input.maxProviderCalls === undefined
        ? undefined
        : input.maxProviderCalls - (totalProviderCalls - totalBefore) - Math.max(0, input.admission?.reservedProviderCalls?.() ?? 0);
    // Provider-failure remedies (design-supervisor-robustness.md §4.3) share
    // one wait budget and one compaction across the whole turn.
    let waitLeft = Math.max(0, input.maxWaitMs ?? 0);
    let quotaWaits = 0;
    let transientRetries = 0;
    let compacted = false;
    let timeoutRetried = false;
    let resends = 0;
    const remedy = (
      failure: ProviderFailure,
      kind: SupervisorRemedy["remedy"],
      waitedMs?: number,
      waitBasis?: SupervisorRemedy["waitBasis"],
      model?: SupervisorModelRef,
    ): void => {
      remedies.push({
        at: new Date().toISOString(),
        failureClass: failure.failureClass,
        remedy: kind,
        message: failure.message,
        ...(waitedMs !== undefined ? { waitedMs } : {}),
        ...(waitBasis !== undefined ? { waitBasis } : {}),
        ...(model !== undefined ? { model: { provider: model.provider, modelId: model.modelId } } : {}),
      });
    };

    /** This turn's full recovery prompt; a fresh session needs it before any follow-up. */
    let opening = "";
    /**
     * The controller's latest rejection prompt this turn, if any: a fresh
     * session is sent the opening and then this, never a re-ask's correction.
     */
    let followUp: string | undefined;
    /** What a session with no chat is sent to retry this turn. */
    const freshPrompt = () => (followUp === undefined ? opening : `${opening}\n\n${followUp}`);

    /**
     * One prompt. A provider error (quota, transient, overflow, auth, unknown) is
     * remedied here without asking the model what to do, or thrown as a
     * SupervisorProviderError; it never reaches admission, so it is never
     * counted as an inadmissible proposal. A reply that arrived but is empty
     * or unreadable is returned for the caller's bounded slip remedies.
     */
    const ask = async (text: string, toolbox: ReturnType<typeof toolsFor>): Promise<string> => {
      let last: SupervisorProviderError | undefined;
      // What the agent should know before this prompt: the outcome of the
      // findings its last reply carried, and the investigation steps it may
      // cite. Pi records neither, so its prompts are sent as they are.
      const notes = [...pendingNotes, ...(protocol === "reply" ? investigationLines(episodeSteps) : [])];
      pendingNotes = [];
      const decorate = (t: string) => (notes.length === 0 ? t : `${notes.join("\n")}\n\n${t}`);
      let sent = decorate(text);
      for (;;) {
        const maxTurns = remainingCalls();
        if (maxTurns !== undefined && maxTurns < 1) {
          if (last !== undefined) throw last.withUnremedied("no provider calls left in the run's budget to retry");
          throw new Error("decide has no provider-call allowance left this turn");
        }
        let reply = "";
        /** A prompt that went silent, or a CLI that died with no result: retried once in a fresh session. */
        let timedOut: SupervisorProviderError | undefined;
        const reservedAtStart = input.admission?.reservedProviderCalls?.() ?? 0;
        try {
          reply = await session.prompt(sent, {
            // GraphLoom's tools exist only for a harness that can call them.
            ...(protocol === "tools" ? { tools: toolbox.tools } : {}),
            // Once a proposal is admitted (or the rejection allowance is spent)
            // the turn is over: no further provider request for a summary.
            done: () => toolbox.proposal() !== undefined || toolbox.exhausted() !== undefined,
            ...(input.signal !== undefined ? { signal: input.signal } : {}),
            ...(maxTurns !== undefined ? { maxTurns } : {}),
            // What a reviewer spends while this prompt runs; what it had spent before is already in maxTurns.
            ...(input.admission?.reservedProviderCalls !== undefined ? { reservedTurns: () => input.admission!.reservedProviderCalls!() - reservedAtStart } : {}),
          });
        } catch (err) {
          // Stop always wins: an aborted prompt is never a timeout to remedy.
          // A session throws `unknown` only for a process that died with no
          // result (a CLI harness, §8), which shares the timeout's one retry.
          if (input.signal?.aborted === true || !isSupervisorProviderError(err) || (err.failureClass !== "timeout" && err.failureClass !== "unknown")) throw err;
          timedOut = err;
        } finally {
          // Charged to the session that made the calls, before any replacement.
          settleTurns();
          collectSteps();
          collectUsage();
          needsOpening = false;
        }
        if (timedOut !== undefined) {
          // A provider that went silent (or never finished) is retried once,
          // in a fresh episode session: the aborted one may still be busy and
          // refuse reuse, and its partial turn is no context worth keeping.
          last = timedOut;
          if (timeoutRetried) throw last.withUnremedied("already retried once");
          if ((remainingCalls() ?? 1) < 1) throw last.withUnremedied("no provider calls left in the run's budget to retry");
          if (openSession === undefined) throw last.withUnremedied("the host cannot open a fresh session");
          timeoutRetried = true;
          try {
            await replaceSession(openSession);
          } catch (err) {
            throw last.withUnremedied(`opening a fresh session failed: ${err instanceof Error ? err.message : String(err)}`);
          }
          remedy({ failureClass: last.failureClass, message: last.providerMessage }, "fresh_session_retry");
          // The fresh session has no chat: a re-ask or rejection follows the full prompt.
          sent = decorate(text.startsWith(opening) ? text : `${opening}\n\n${text}`);
          continue;
        }
        if (toolbox.proposal() !== undefined || toolbox.exhausted() !== undefined) return reply;
        const failure = session.lastReplyFailure?.();
        if (
          failure?.failureClass === "interrupted" &&
          resends < MAX_INTERRUPTED_RESENDS &&
          input.signal?.aborted !== true &&
          (remainingCalls() ?? 1) >= 1 &&
          session.omitLastExchange?.() === true
        ) {
          // The provider dropped output the model generated (billed, never
          // delivered). The model did not choose to stop, so nothing is wrong
          // with what it was asked: the half turn is taken out of its context
          // and the identical prompt is sent again, with no correction text.
          resends += 1;
          remedy(failure, "resend_interrupted");
          continue;
        }
        if (
          failure === undefined ||
          failure.failureClass === "interrupted" ||
          failure.failureClass === "empty" ||
          failure.failureClass === "malformed"
        ) {
          return reply;
        }
        last = new SupervisorProviderError(failure);
        switch (failure.failureClass) {
          case "quota": {
            if (failure.retryAt === undefined && quotaRetryMs === undefined) {
              throw last.withUnremedied("the provider gave no reset time to wait for");
            }
            if (quotaWaits >= MAX_QUOTA_WAITS) {
              throw last.withUnremedied(`still over quota after ${MAX_QUOTA_WAITS} waits in this turn`);
            }
            if ((remainingCalls() ?? 1) < 1) throw last.withUnremedied("no provider calls left in the run's budget to retry");
            const waitBasis = failure.retryAt !== undefined ? ("provider" as const) : ("operator" as const);
            const waitMs =
              failure.retryAt !== undefined ? Math.max(0, Date.parse(failure.retryAt) - Date.now()) : quotaRetryMs!;
            if (waitMs > waitLeft) {
              throw last.withUnremedied(
                (waitBasis === "provider"
                  ? `the reset at ${failure.retryAt} is ${Math.ceil(waitMs / 1000)}s away`
                  : `the provider gave no reset time, and the operator's quotaRetryMs wait is ${Math.ceil(waitMs / 1000)}s`) +
                  `; ${Math.floor(waitLeft / 1000)}s of the run's wait budget remain`,
              );
            }
            const started = Date.now();
            await abortableSleep(waitMs, input.signal);
            const elapsed = Date.now() - started;
            const waited = Math.min(waitLeft, input.signal?.aborted === true ? elapsed : Math.max(waitMs, elapsed));
            waitLeft -= waited;
            quotaWaits += 1;
            remedy(failure, "wait_and_retry", waited, waitBasis);
            if (input.signal?.aborted) throw new Error("supervisor prompt aborted");
            continue;
          }
          case "transient": {
            // A provider-side failure (5xx, overloaded, "please retry"): back
            // off exponentially, or until the retry time the provider states.
            if (transientRetries >= MAX_TRANSIENT_RETRIES) {
              throw last.withUnremedied(`still failing after ${MAX_TRANSIENT_RETRIES} retries in this turn`);
            }
            if ((remainingCalls() ?? 1) < 1) throw last.withUnremedied("no provider calls left in the run's budget to retry");
            const waitBasis = failure.retryAt !== undefined ? ("provider" as const) : ("backoff" as const);
            const waitMs =
              failure.retryAt !== undefined
                ? Math.max(0, Date.parse(failure.retryAt) - Date.now())
                : transientRetryBaseMs * 2 ** transientRetries;
            if (waitMs > waitLeft) {
              throw last.withUnremedied(
                (waitBasis === "provider"
                  ? `the provider's retry time ${failure.retryAt} is ${Math.ceil(waitMs / 1000)}s away`
                  : `retry ${transientRetries + 1} needs a ${Math.ceil(waitMs / 1000)}s backoff`) +
                  `; ${Math.floor(waitLeft / 1000)}s of the run's wait budget remain`,
              );
            }
            const started = Date.now();
            await abortableSleep(waitMs, input.signal);
            const elapsed = Date.now() - started;
            const waited = Math.min(waitLeft, input.signal?.aborted === true ? elapsed : Math.max(waitMs, elapsed));
            waitLeft -= waited;
            transientRetries += 1;
            remedy(failure, "backoff_and_retry", waited, waitBasis);
            if (input.signal?.aborted) throw new Error("supervisor prompt aborted");
            continue;
          }
          case "overflow": {
            if (compacted) throw last.withUnremedied("already compacted and retried once in this turn");
            if (session.compact === undefined && !capabilities.compaction && openSession !== undefined) {
              // A harness that compacts on its own (a CLI) overflowed anyway:
              // retry once in a fresh session, with the case file as memory (§8).
              if ((remainingCalls() ?? 1) < 1) throw last.withUnremedied("no provider calls left in the run's budget to retry");
              compacted = true;
              try {
                await replaceSession(openSession);
              } catch (err) {
                throw last.withUnremedied(`opening a fresh session failed: ${err instanceof Error ? err.message : String(err)}`);
              }
              remedy(failure, "fresh_session_retry");
              sent = decorate(text.startsWith(opening) ? text : `${opening}\n\n${text}`);
              continue;
            }
            if (session.compact === undefined) throw last.withUnremedied("the session cannot compact");
            const left = remainingCalls();
            if (left !== undefined && left < COMPACT_AND_RETRY_CALLS) {
              throw last.withUnremedied(`compacting and retrying needs ${COMPACT_AND_RETRY_CALLS} provider calls; ${left} remain`);
            }
            compacted = true;
            try {
              await session.compact(input.signal !== undefined ? { signal: input.signal } : undefined);
            } catch (err) {
              throw last.withUnremedied(`compaction failed: ${err instanceof Error ? err.message : String(err)}`);
            } finally {
              if (session.drainTurnCount !== undefined) {
                settleTurns();
              } else {
                // A session that cannot count turns is charged compaction's upper bound.
                providerCalls += COMPACTION_PROVIDER_CALLS;
                totalProviderCalls += COMPACTION_PROVIDER_CALLS;
              }
            }
            remedy(failure, "compact_and_retry");
            continue;
          }
          default:
            throw last;
        }
      }
    };

    /** A reply with no admitted tool call: a JSON decision, or why it is not one (empty or malformed). */
    const readReply = (reply: string): { proposal: SupervisorProposal } | { failure: ProviderFailure } => {
      const classified = session.lastReplyFailure?.();
      if (classified?.failureClass === "empty" || classified?.failureClass === "interrupted") return { failure: classified };
      if (reply.trim() === "") return { failure: { failureClass: "empty", message: "the reply had no tool call or text" } };
      try {
        return { proposal: parseSupervisorDecision(reply) };
      } catch (err) {
        return {
          failure: {
            failureClass: "malformed",
            message: `${err instanceof Error ? err.message : String(err)}; reply began: ${JSON.stringify(reply.slice(0, 160))}`,
          },
        };
      }
    };

    type JsonRead =
      | { proposal: SupervisorProposal }
      | { failure: ProviderFailure }
      | { inspect: InspectRequest[] };
    /**
     * The reply protocol's final message (harnesses without tool calling): a
     * decision, whose findings go to the case file first; a request for
     * GraphLoom's inspection; or a switch to another configured model.
     */
    const readJsonReply = async (reply: string): Promise<JsonRead> => {
      const classified = session.lastReplyFailure?.();
      if (classified?.failureClass === "empty" || classified?.failureClass === "interrupted") return { failure: classified };
      if (reply.trim() === "") return { failure: { failureClass: "empty", message: "the reply had no text" } };
      let parsed: ReturnType<typeof parseSupervisorReply>;
      try {
        parsed = parseSupervisorReply(reply);
      } catch (err) {
        return {
          failure: {
            failureClass: "malformed",
            message: `${err instanceof Error ? err.message : String(err)}; reply began: ${JSON.stringify(reply.slice(0, 160))}`,
          },
        };
      }
      if (parsed.kind === "inspect") return { inspect: parsed.requests };
      if (parsed.kind === "switch_model") {
        const target = findConfigured(configured, parsed);
        if (target === undefined) {
          return {
            failure: {
              failureClass: "malformed",
              message: `${parsed.provider}/${parsed.modelId} is not a configured model of the ${harness.name} harness (configured: ${configured
                .map((m) => `${m.provider}/${m.modelId}`)
                .join(", ")}); a model on another harness needs \`graphloom resume --supervisor <harness>\``,
            },
          };
        }
        return { proposal: { type: "switch_model", provider: target.provider, modelId: target.modelId, reason: parsed.reason } };
      }
      for (const refused of parsed.refusedFindings ?? []) pendingNotes.push(`Finding not recorded (${refused}); a finding is {"kind": "fact" | "refuted" | "open", "text", "evidence": [refs]}`);
      for (const finding of parsed.findings) {
        if (input.recordFinding === undefined) {
          pendingNotes.push(`Finding not recorded (this turn takes no findings): ${clipText(finding.text, 160)}`);
          continue;
        }
        try {
          const outcome = await input.recordFinding(finding);
          pendingNotes.push(
            outcome.kept
              ? `Finding kept${outcome.id !== undefined ? ` as ${outcome.id}` : ""}: ${clipText(finding.text, 160)}`
              : `Finding not kept (${outcome.reason ?? "refused"}): ${clipText(finding.text, 160)}`,
          );
        } catch (err) {
          pendingNotes.push(`Finding not kept (${err instanceof Error ? err.message : String(err)}): ${clipText(finding.text, 160)}`);
        }
      }
      return { proposal: parsed.decision };
    };

    let inspectRounds = 0;
    /**
     * Run an `inspect` reply's requests on GraphLoom's own inspection tools
     * (the controller's probes, on its state copy) and send back what they
     * returned. Past MAX_INSPECT_ROUNDS a further request is a slip.
     */
    const answerInspect = async (requests: InspectRequest[], box: ReturnType<typeof toolsFor>): Promise<string> => {
      inspectRounds += 1;
      if (inspectRounds > MAX_INSPECT_ROUNDS) {
        return remedySlip({
          failureClass: "malformed",
          message: `asked to inspect again after the ${MAX_INSPECT_ROUNDS} inspect rounds a turn allows; reply with a decision`,
        });
      }
      const results: InspectResult[] = [];
      for (const [i, request] of requests.entries()) {
        const tool = INSPECTION_TOOL_NAMES.includes(request.tool as (typeof INSPECTION_TOOL_NAMES)[number])
          ? box.tools.find((t) => t.name === request.tool)
          : undefined;
        if (tool === undefined) {
          results.push({ request, text: `Error: ${request.tool} is not an inspection GraphLoom offers this turn` });
          continue;
        }
        try {
          // The inspection tools need neither progress updates nor an extension context.
          const execute = tool.execute as unknown as (id: string, params: Record<string, unknown>, signal?: AbortSignal) => Promise<{
            content?: Array<{ type?: string; text?: string }>;
          }>;
          const out = await execute(`inspect-${inspectRounds}-${i + 1}`, request.args, input.signal);
          results.push({ request, text: (out.content ?? []).map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("\n") });
        } catch (err) {
          results.push({ request, text: `Error: ${err instanceof Error ? err.message : String(err)}` });
        }
      }
      return ask(buildInspectResultPrompt(results, MAX_INSPECT_ROUNDS - inspectRounds, box.offered), box);
    };

    let toolbox = toolsFor();
    opening = buildRecoveryPrompt(input, {
      current: { provider: binding.provider, modelId: binding.modelId },
      configured,
      offered: toolbox.offered,
      protocol,
    });
    if (input.rejection !== undefined) followUp = buildRejectionPrompt(input.rejection, toolbox.offered, protocol);
    let text = await ask(needsOpening ? freshPrompt() : (followUp ?? opening), toolbox);

    // Empty (e.g. thinking-only) and malformed replies are model slips, not
    // provider errors: each gets the next of three bounded remedies, then the
    // turn stops naming what was tried. Every attempt is charged to the
    // turn's allowance like any other call.
    const slipTried: string[] = [];
    const slipSkipped: string[] = [];
    let reasked = false;
    let slipFresh = false;
    let slipModel = false;
    /** Apply the next slip remedy and return its reply, or throw once none is left. */
    const remedySlip = async (failure: ProviderFailure): Promise<string> => {
      const stop = (why?: string) =>
        new SupervisorProviderError(
          failure,
          [...(slipTried.length > 0 ? [`already ${slipTried.join(", then ")} in this turn`] : []), ...slipSkipped, ...(why !== undefined ? [why] : [])].join("; "),
        );
      if (input.signal?.aborted === true) throw new SupervisorProviderError(failure, "the run stopped");
      if ((remainingCalls() ?? 1) < 1) throw stop("no provider calls left in the run's budget to retry");
      if (!reasked) {
        // 1. Ask again in the same session, saying what was wrong.
        reasked = true;
        slipTried.push("re-asked once");
        remedy(failure, "reask");
        toolbox = toolsFor();
        return ask(buildReaskPrompt(failure.message, toolbox.offered, protocol), toolbox);
      }
      const open = openSession;
      if (!slipFresh) {
        // 2. Retry the turn in a fresh episode session: none of the slipped
        // replies is context worth keeping.
        slipFresh = true;
        if (open === undefined) {
          slipSkipped.push("the host cannot open a fresh session");
        } else {
          let opened = false;
          try {
            await replaceSession(open);
            opened = true;
          } catch (err) {
            slipSkipped.push(`opening a fresh session failed: ${err instanceof Error ? err.message : String(err)}`);
          }
          if (opened) {
            slipTried.push("retried in a fresh session");
            remedy(failure, "fresh_session_retry");
            toolbox = toolsFor();
            return ask(freshPrompt(), toolbox);
          }
        }
      }
      if (!slipModel && open !== undefined) {
        // 3. Retry on the next operator-configured model, for this turn only.
        slipModel = true;
        const current = { provider: session.provider, modelId: session.modelId };
        const next = nextConfiguredModel(configured, current);
        if (next === undefined) {
          slipSkipped.push("no other configured model to try");
        } else {
          const name = `${next.provider}/${next.modelId}`;
          let entered = false;
          try {
            await enterTransientModel(open, next);
            entered = true;
          } catch (err) {
            slipSkipped.push(`opening a session on ${name} failed: ${err instanceof Error ? err.message : String(err)}`);
          }
          if (entered) {
            slipTried.push(`retried on ${name}`);
            remedy(failure, "model_retry", undefined, undefined, next);
            toolbox = toolsFor();
            opening = buildRecoveryPrompt(input, { current: next, configured, offered: toolbox.offered, protocol });
            return ask(freshPrompt(), toolbox);
          }
        }
      }
      throw stop();
    };
    for (;;) {
      const exhausted = toolbox.exhausted();
      if (exhausted !== undefined) {
        throw new Error(`inadmissible proposal limit reached this turn: ${exhausted.action}: ${exhausted.reason}`);
      }
      // Models without tool calling may still reply with the decision as
      // JSON, bypassing the admission tools' in-turn checks; that path gets
      // the same chances to self-correct within this decide().
      let proposal = toolbox.proposal();
      if (proposal === undefined) {
        const read = protocol === "reply" ? await readJsonReply(text) : readReply(text);
        if ("failure" in read) {
          // An empty or unreadable reply gets the next slip remedy before it
          // counts as a failed turn. It is not an inadmissible proposal:
          // nothing was proposed.
          text = await remedySlip(read.failure);
          continue;
        }
        if ("inspect" in read) {
          text = await answerInspect(read.inspect, toolbox);
          continue;
        }
        const normalized = normalizeProposalInput(read.proposal, input.view.executors);
        proposal = normalized.proposal;
        if (normalized.paths.length > 0) input.admission?.normalized?.(normalized.paths);
      }
      if (!("action" in proposal)) return proposal;
      if (input.admission !== undefined) {
        // Admitted tool calls already passed these checks; a JSON reply has
        // not. The original proposal is judged, never a sanitized rewrite:
        // a local refusal is charged to the turn's allowance like the
        // controller's own, and the model is asked again in this decide().
        const local = localRefusal(proposal.action, input.view.agentSessions ?? [], input.view.generation);
        const rejection =
          local !== undefined
            ? await input.admission.refuse(proposal.action.type, local)
            : await input.admission.check(proposal);
        if (rejection === undefined) return proposal;
        if (rejection.remaining <= 0 || input.signal?.aborted === true || (remainingCalls() ?? 1) < 1) {
          throw new Error(`inadmissible proposal: ${rejection.action}: ${rejection.reason}`);
        }
        toolbox = toolsFor();
        followUp = buildRejectionPrompt(rejection, toolbox.offered, protocol);
        text = await ask(followUp, toolbox);
        continue;
      }
      // Without the controller's check (legacy path), repair what the tools
      // would have refused rather than let it reach admission.
      const sanitized = sanitizeProposal(proposal, input.view.agentSessions ?? [], input.view.generation);
      if (!("action" in sanitized)) return sanitized;
      // A JSON-only reply never went through the admission tools' own
      // repeated-proposal rejection: reject it here instead of letting a
      // repeated no-progress proposal through.
      const key = supervisorProposalKey(input.trigger.code, sanitized.action);
      const already = input.view.escalation?.repeatedProposals[key]?.count ?? 0;
      if (already + 1 >= 3) {
        throw new Error(
          `this exact ${sanitized.action.type} proposal would be the ${already + 1 === 3 ? "3rd" : `${already + 1}th`} time with no progress since the controller last checked; propose something that would change the outcome, or stop`,
        );
      }
      return sanitized;
    }
  }

  return {
    sessionId: logicalSessionId,
    requiresCitedEvidence: options.requireCitedEvidence !== false,
    get binding() {
      return {
        ...binding,
        switchJournal: [...switchJournal],
      };
    },

    drainProviderCalls() {
      const n = providerCalls;
      providerCalls = 0;
      return n;
    },

    outstandingProviderCalls() {
      return session.peekTurnCount !== undefined ? session.peekTurnCount() : 1;
    },

    drainRemedies() {
      const drained = remedies;
      remedies = [];
      return drained;
    },

    drainInvestigation() {
      const drained = undrainedSteps;
      undrainedSteps = [];
      return drained;
    },

    drainUsage() {
      const drained = undrainedUsage;
      undrainedUsage = undefined;
      return drained;
    },

    investigationSteps() {
      return episodeSteps.map((s) => ({ ...s }));
    },

    candidateCodingRoot() {
      return codingRoot;
    },

    async grantCandidateCoding(candidateRoot: string) {
      if (closed) {
        throw new Error("supervisor is closed");
      }
      if (!session.grantCandidateCoding) {
        throw new Error("supervisor session cannot grant candidate coding tools");
      }
      // Same session identity for every repair round — only the scoped root changes.
      await session.grantCandidateCoding(candidateRoot);
      codingRoot = candidateRoot;
    },

    async revokeCandidateCoding() {
      codingRoot = undefined;
      await session.revokeCandidateCoding?.();
    },

    async decide(input: SupervisorInput): Promise<SupervisorProposal> {
      if (closed) {
        throw new Error("supervisor is closed");
      }
      if (input.maxProviderCalls !== undefined && input.maxProviderCalls < 1) {
        throw new Error("decide has no provider-call allowance");
      }
      await enterEpisode(input.episodeId, input.priorInvestigationSteps);
      try {
        return await decideTurn(input);
      } finally {
        // A turn that ended on a transient model leaves the episode on its bound one.
        await leaveTransientModel();
      }
    },

    async patchCandidate(args: CandidatePatchRequest) {
      if (closed) {
        throw new Error("supervisor is closed");
      }
      assertGrantedRoot(codingRoot, args.candidateRoot);
      const maxTurns = args.maxProviderCalls;
      if (maxTurns !== undefined && maxTurns < 1) {
        throw new Error("patchCandidate has no provider-call allowance");
      }
      let text: string;
      try {
        text = await session.prompt(buildRepairPrompt(args), {
          timeoutMs: patchTimeoutMs,
          ...(maxTurns !== undefined ? { maxTurns } : {}),
          ...(args.signal !== undefined ? { signal: args.signal } : {}),
        });
      } finally {
        settleTurns();
        collectSteps();
      }
      const summary = text.trim().slice(0, MAX_PATCH_SUMMARY_CHARS);
      return { summary: summary === "" ? "(no summary returned)" : summary };
    },

    async switchModel(args) {
      if (closed) {
        throw new Error("supervisor is closed");
      }
      const to = { provider: args.provider, modelId: args.modelId };
      const from = { provider: binding.provider, modelId: binding.modelId };
      const record: ModelSwitchRecord = {
        at: new Date().toISOString(),
        from,
        to,
        reason: args.reason,
        status: "intent",
      };
      switchJournal.push(record);
      const target = findConfigured(configured, to);
      if (!target) {
        record.status = "failed";
        record.error = `model not configured: ${to.provider}/${to.modelId}; refusing silent fallback`;
        throw new Error(record.error);
      }

      try {
        if (capabilities.inSessionModelSwitch || openSession === undefined) {
          await session.setModel(target);
        } else {
          // The old transcript is never resumed under another model: the
          // episode continues in a fresh session on the target, which is sent
          // the turn's full prompt next (§4.4); the case file is its memory.
          await replaceSession(openSession, target);
          needsOpening = true;
        }
        syncBindingModel();
        record.status = "committed";
      } catch (err) {
        record.status = "failed";
        record.error = err instanceof Error ? err.message : String(err);
        syncBindingModel();
        throw err;
      }
    },

    async close() {
      if (closed) return;
      closed = true;
      await session.close();
    },
  };
}

function isConfigured(configured: SupervisorModelRef[], ref: SupervisorModelRef): boolean {
  return findConfigured(configured, ref) !== undefined;
}

/**
 * The configured model after `current` in the operator's order (wrapping), or
 * undefined when no other model is configured.
 */
export function nextConfiguredModel(
  configured: readonly SupervisorModelRef[],
  current: { provider: string; modelId: string },
): SupervisorModelRef | undefined {
  const at = configured.findIndex((m) => m.provider === current.provider && m.modelId === current.modelId);
  for (let i = 1; i <= configured.length; i += 1) {
    const m = configured[(at + i + configured.length) % configured.length]!;
    if (m.provider !== current.provider || m.modelId !== current.modelId) return m;
  }
  return undefined;
}

/** The operator's own configured entry for `ref` (carries its thinkingLevel), or undefined if not configured. */
export function findConfigured(
  configured: SupervisorModelRef[],
  ref: { provider: string; modelId: string },
): SupervisorModelRef | undefined {
  return configured.find((m) => m.provider === ref.provider && m.modelId === ref.modelId);
}

/** The admission tools' own pre-checks, applied to a JSON-only proposal. */
function localRefusal(
  action: GraphAction,
  agentSessions: readonly AgentSessionView[],
  generation: number,
): string | undefined {
  if (action.type === "dispatch") {
    return jobShapeRefusal(action.job) ?? writeScopeRefusal(action.job) ?? continuationRefusal(action.job, agentSessions, generation);
  }
  if (action.type === "observe") {
    const escaping = escapingObservePath(action.observe.paths);
    return escaping === undefined ? undefined : `observe paths are relative to the run worktree; ${escaping} is not`;
  }
  return undefined;
}

/**
 * Repair what the tool-call path's reject() would have let the model correct
 * in-turn, so a text-only reply cannot reach the controller with a mistake
 * that hard-stops the whole run instead of being recoverable.
 *
 * - An invalid continueFrom is dropped: the dispatch still runs (fresh
 *   session, same instruction and writeScope), which is a far better outcome
 *   than losing the run to it.
 * - A work job missing its writeScope cannot be safely defaulted (there is no
 *   safe scope to invent), so the dispatch is replaced with a reenter of the
 *   same stage instead: safe, and it gives the supervisor another turn to
 *   dispatch that work with a real writeScope.
 * - An observe action keeps only the paths that do not escape the worktree.
 */
function sanitizeProposal(
  proposal: SupervisorProposal,
  agentSessions: readonly AgentSessionView[],
  generation: number,
): SupervisorProposal {
  if (!("action" in proposal)) return proposal;
  const { action } = proposal;
  if (action.type === "dispatch") {
    const scopeRefusal = writeScopeRefusal(action.job);
    if (scopeRefusal !== undefined) {
      return { ...proposal, action: { type: "reenter", reenter: { stageId: action.job.stageId, reason: scopeRefusal } } };
    }
    if (continuationRefusal(action.job, agentSessions, generation) === undefined) return proposal;
    const { continueFrom: _continueFrom, ...job2 } = action.job;
    void _continueFrom;
    return { ...proposal, action: { ...action, job: job2 } };
  }
  if (action.type === "observe" && action.observe.paths !== undefined) {
    const escaping = action.observe.paths.filter(
      (p) => escapingObservePath([p]) === undefined,
    );
    if (escaping.length === action.observe.paths.length) return proposal;
    return { ...proposal, action: { ...action, observe: { ...action.observe, paths: escaping } } };
  }
  return proposal;
}

/**
 * Why each recovery trigger code fired and which actions are, or are not, a
 * usable remedy given it — "what #97 did for correction_limit," generalized.
 * A code absent here (`supervise`, `unhandled`) gets no fixed guidance: read
 * the trigger's own message instead.
 */
const TRIGGER_GUIDANCE: Partial<Record<string, string>> = {
  // The controller already refused the graph's own work dispatch for the
  // current stage and discarded it unrun (see
  // packages/controller/src/escalation.ts's settleCorrectionTrial):
  // reenter does not clear that, so reenter then return only sends the
  // graph back to the same refusal; it is not a usable remedy here.
  correction_limit:
    'This episode\'s trigger is correction_limit: the controller already refused the graph\'s own next work dispatch for the current stage and discarded it unrun, because that stage hit its correction-trial limit. reenter does not clear that limit, so reenter then return only sends the graph back to the same refusal; it is not a usable remedy here. Dispatch that stage\'s work yourself (job.purpose "work", kind "agent", continuing the stage\'s earlier agent session with job.continueFrom when agentSessions has one for its dispatch key) to make real progress, or stop if the underlying problem is genuinely unrepairable. A work job\'s writeScope is required and must be non-empty; when you do not know this stage\'s own narrower convention, job.writeScope: ["."] (the whole worktree) is always valid — do not omit writeScope or the controller refuses the dispatch outright.',
  stalled:
    "This episode's trigger is stalled: the graph proposed the exact same decision twice with no progress since it last proposed it. Propose something that would actually change the outcome, not the same action again; reenter or dispatch new work for the stage are usually more useful than return.",
  executor_failed:
    "This episode's trigger is executor_failed: an executor reported failure or an abnormal result. Check this stage's own agentSessions entries' executorId first: only when it shows the default built-in agent executor, graphloom.agent/run, does a plain instruction-only dispatch (no input needed) retry safely yourself. For any other pinned executor — the usual case for a plugin's own work/review stages — its input shape (e.g. input.assignment, a harness choice) is plugin-specific and visible to you only when executors lists it, so a guessed dispatch usually fails the executor's own input schema validation rather than retrying anything; return instead, so the graph's own advance() reissues the dispatch with the input shape it already knows. Repairing the executor's package, or stopping, are the remedies when return does not change the outcome.",
  environment_changed:
    "This episode's trigger is environment_changed: a file the graph's environment declaration pins no longer matches what it was written against, at the run's pinned base commit. When the file changed in the base (the run's own change does not touch it) and the sourceRepair grant is true, qualify_repair target environment re-pins it to the observed digest: the controller reruns the environment checks against the re-pinned declaration and admits it only if they pass, then return. A declaration the plugin's own code writes can also be updated by a plugin repair (qualify_repair target plugin); a pin the task config supplies cannot, since every candidate describes the same pinned config. The run stays blocked otherwise.",
  plugin_crash:
    "This episode's trigger is plugin_crash: the graph plugin itself failed while deciding. A plugin repair (qualify_repair target plugin) may fix it when the bundle is source-repairable; otherwise stop, citing the failure.",
  plugin_timeout:
    "This episode's trigger is plugin_timeout: the graph plugin did not respond in time. Reentering rarely helps if the plugin itself is hanging; prefer a plugin repair when the bundle is source-repairable, or stop.",
  plugin_inadmissible:
    "This episode's trigger is plugin_inadmissible: the graph acted for a node that no declared edge reaches from the tail, which is a defect of the plugin's code; nodes, edges, start and terminal are fixed for the run and you cannot add one. The message names the tail, the node and the declared out-edges. Read the plugin's own records for why it chose that node. A plugin repair (qualify_repair target plugin) is the remedy: change the code that decides, never the graph's declared edges. A reenter or return only gives the graph the same state and the same refusal, so use it only to leave a node along a declared out-edge when the records show that fits. If a repair is not possible or does not qualify, stop with reason needs-repair, retryable false, and a blocker citing the node, the tail, the out-edges and the evidence; open nothing on the pull request.",
  plugin_malformed:
    "This episode's trigger is plugin_malformed: the graph returned a decision the controller could not validate. A plugin repair (qualify_repair target plugin) may fix it when the bundle is source-repairable; otherwise stop, citing what was malformed.",
  quota_partial:
    "This episode's trigger is quota_partial: the harness hit its usage limit in the middle of a job that may already have changed the worktree or called tools, and that job's agent session cannot be continued. The controller waited out the limit's reset before this episode. Observe the worktree and the stage's evidence first, then dispatch the stage's remaining work from what is actually there (not the original assignment blindly), or return when the graph can decide from the current state.",
  supervisor_node_settled:
    "This episode's trigger is supervisor_node_settled: the supervisor-only node of the open side visit settled. Its validators minted a receipt for every one of its requirements, and the trigger's message cites each receipt with its requirement, validator binding and the validator's reason, and names the node's out-edges; its evidenceRefs are the records the receipts accepted. Read those records and reasons (get_evidence, list_receipts), then leave the node with reenter along the out-edge whose target fits the result, citing the evidence that shows it: the node's own records say which fits, the controller does not. To a live-path node the leave is a reentry (one correction); to a node off the live path, a forward move from the tail (no correction). When the result is not one you can act on, you still leave along an out-edge, without relying on the receipt. return does not leave the node: the controller opens this trigger again at the graph's next step, and after three inadmissible proposals in a turn its safe default is a retryable stop naming the node.",
  operator_answer:
    "This episode's trigger is operator_answer: the operator answered the question an earlier episode or the graph's own stop asked, and the case file's operator answers hold the question and the answer (the trigger cites its operator-answer evidence). The answer is the operator's decision: act on it to make the graph advance from the run's existing state and receipts, for example reenter the stage whose work the answer settles with an instruction that carries the answer and return, or return when the graph can act on it itself. Do not ask the same question again; stop only when the answer itself leaves the run blocked, saying why. This episode keeps the offered nodes of the episode that asked, and no others.",
  contract_violation:
    "This episode's trigger is contract_violation: an agent result repeatedly failed to match its job's declared result contract (a missing/mis-typed field, or a reference id outside the set it was shown) even after the harness gave it a chance to correct it in-turn. Re-dispatch the stage's work with a more explicit instruction about the required shape, or switch to another pinned executor for it, if the contract itself looks right. If the trigger message shows the contract's own schema or reference set is wrong for what the stage actually needs, qualify_repair target plugin instead (when the bundle is source-repairable) rather than repeating the same dispatch.",
};

/** Re-ask within the same turn after the controller refused a proposal; the run has not changed since. */
export function buildRejectionPrompt(
  rejection: NonNullable<SupervisorInput["rejection"]>,
  offered: readonly GraphLoomSupervisorAction[],
  protocol: DecisionProtocol = "tools",
): string {
  return [
    `Rejected: ${rejectionText(rejection)}.`,
    "Nothing in the run changed. Propose one admissible action now, using the current values above.",
    protocol === "tools"
      ? `Call one GraphLoom tool: ${actionList(offered)}.`
      : `Reply with one JSON decision whose action type is ${actionList(offered)}.`,
  ].join("\n");
}

/** Re-ask once after a reply that was neither a tool call nor a readable GraphDecision. */
export function buildReaskPrompt(
  err: unknown,
  offered: readonly GraphLoomSupervisorAction[],
  protocol: DecisionProtocol = "tools",
): string {
  return [
    `Your reply could not be read as a decision: ${err instanceof Error ? err.message : String(err)}.`,
    protocol === "tools"
      ? `Call one GraphLoom tool (${actionList(offered)}), or reply with one GraphDecision as JSON ({"reason", "action": {"type", ...}}).`
      : `Reply with exactly one JSON object and nothing else: a GraphDecision ({"reason", "action": {"type", ...}, "evidence": [...]}) whose action type is ${actionList(offered)}, an inspect request ({"inspect": [{"tool", "args"}]}), or {"switch_model": {"provider", "modelId", "reason"}}.`,
  ].join("\n");
}

/** One `inspect` request and the bounded text its inspection tool returned. */
export interface InspectResult {
  request: InspectRequest;
  text: string;
}

/** The answer to an `inspect` reply, sent as the next user turn of the same session. */
export function buildInspectResultPrompt(
  results: readonly InspectResult[],
  roundsLeft: number,
  offered: readonly GraphLoomSupervisorAction[],
): string {
  return [
    "GraphLoom inspection results:",
    ...results.flatMap(({ request, text }) => [
      `${request.tool} ${JSON.stringify(request.args)}:`,
      "```",
      text,
      "```",
    ]),
    roundsLeft > 0
      ? `Reply with one JSON decision (action type ${actionList(offered)}), or another inspect request (${roundsLeft} round${roundsLeft === 1 ? "" : "s"} left this turn).`
      : `That was the last inspect round this turn. Reply with one JSON decision now (action type ${actionList(offered)}).`,
  ].join("\n");
}

function actionList(offered: readonly string[]): string {
  if (offered.length <= 1) return offered.join("");
  return `${offered.slice(0, -1).join(", ")}, or ${offered[offered.length - 1]}`;
}

export function buildRecoveryPrompt(
  input: SupervisorInput,
  models?: {
    current: SupervisorModelRef;
    configured: readonly SupervisorModelRef[];
    /** The action tools offered this turn; defaults to those the input's admission facts allow. */
    offered?: readonly GraphLoomSupervisorAction[];
    /** How the decision comes back (default `tools`, the Pi prompt). */
    protocol?: DecisionProtocol;
  },
): string {
  const offered = models?.offered ?? offeredActions(input.admission?.facts);
  const tools = (models?.protocol ?? "tools") === "tools";
  const currentGeneration = currentGenerationEvidence(input.view.evidence, input.view.generation);
  // Every list below is capped so the prompt stays the same size however long
  // the run has been going: the case file carries what earlier episodes
  // established, and evidence is described for the current generation only.
  const receipts = input.view.receipts;
  const sessions = continuableSessions(input.view.agentSessions ?? []);
  const candidates = input.view.repairCandidates ?? [];
  const repeated = Object.entries(input.view.escalation?.repeatedProposals ?? {});
  const viewSummary = {
    runId: input.runId,
    episodeId: input.episodeId,
    trigger: {
      code: input.trigger.code,
      message: clipMiddle(input.trigger.message, MAX_TRIGGER_MESSAGE_CHARS),
      ...(input.trigger.evidenceRefs !== undefined
        ? { evidenceRefs: input.trigger.evidenceRefs.slice(0, MAX_PROMPT_TRIGGER_REFS) }
        : {}),
    },
    current: input.view.current,
    recoveryEpisodeId: input.view.recoveryEpisodeId,
    budgets: input.view.budgets,
    outstanding: input.view.outstanding.slice(-MAX_PROMPT_LIST),
    receipts: receipts.slice(-MAX_PROMPT_RECEIPTS).map((r) => ({
      id: r.id,
      stageId: r.stageId,
      valid: r.valid,
      requirementId: r.requirementId,
    })),
    ...(receipts.length > MAX_PROMPT_RECEIPTS ? { olderReceipts: receipts.length - MAX_PROMPT_RECEIPTS } : {}),
    evidence: {
      total: input.view.evidence.length,
      currentGeneration: currentGeneration.length,
    },
    // The current generation's own evidence, described rather than just named;
    // older generations are counted only, and a fact an earlier episode
    // verified about them reaches this one through the case file.
    currentGenerationEvidence: currentGeneration.slice(-MAX_CURRENT_GENERATION_EVIDENCE).map((e) => describeRecoveryEvidence(e)),
    generation: input.view.generation,
    stateRevision: input.view.stateRevision,
    activeVersion: input.view.activeVersion,
    ...(input.view.candidateDigest !== undefined ? { candidateDigest: input.view.candidateDigest } : {}),
    repairCandidates: candidates.slice(-MAX_PROMPT_CANDIDATES).map((c) => ({
      ...c,
      ...(c.preflightSummary !== undefined ? { preflightSummary: clipText(c.preflightSummary, MAX_SUMMARY_CHARS) } : {}),
      ...(c.patchSummary !== undefined ? { patchSummary: clipText(c.patchSummary, MAX_SUMMARY_CHARS) } : {}),
      ...(c.rejectionReason !== undefined ? { rejectionReason: clipText(c.rejectionReason, MAX_SUMMARY_CHARS) } : {}),
      reason: clipText(c.reason, MAX_SUMMARY_CHARS),
    })),
    ...(candidates.length > MAX_PROMPT_CANDIDATES ? { olderRepairCandidates: candidates.length - MAX_PROMPT_CANDIDATES } : {}),
    // Only sessions a dispatch may still continue (none has continued them yet).
    agentSessions: sessions.slice(-MAX_PROMPT_LIST),
    // The graph's own recorded checks, verbatim, per requirement: what validate with rerun would run.
    ...((input.view.recheckJobs ?? []).length > 0
      ? { recheckJobs: input.view.recheckJobs!.slice(0, MAX_PROMPT_LIST).map((j) => ({ ...j, ...(j.refused !== undefined ? { refused: clipText(j.refused, MAX_SUMMARY_CHARS) } : {}) })) }
      : {}),
    // Each executor's declared input shape, so a dispatch's job.input can be composed before it is refused.
    ...(input.view.executors !== undefined && input.view.executors.length > 0
      ? {
          executors: input.view.executors.slice(0, MAX_PROMPT_LIST).map((e) => {
            // An executor may declare an effect and its grant without declaring an input shape.
            const text = e.inputShape !== undefined ? JSON.stringify(e.inputShape) : undefined;
            return {
              id: e.id,
              ...(e.inputShape !== undefined && text !== undefined ? { inputShape: text.length <= MAX_SHAPE_CHARS ? e.inputShape : clipText(text, MAX_SHAPE_CHARS) } : {}),
              ...(e.effect !== undefined ? { effect: e.effect } : {}),
              ...(e.effectGranted !== undefined ? { effectGranted: e.effectGranted } : {}),
            };
          }),
        }
      : {}),
    ...(input.view.repairAuthority !== undefined ? { repairAuthority: input.view.repairAuthority } : {}),
    ...(input.view.escalation !== undefined
      ? {
          escalation: {
            correctionTrials: input.view.escalation.correctionTrials,
            handoff: input.view.escalation.handoff,
            repeatedProposals: Object.fromEntries(repeated.slice(-MAX_PROMPT_LIST)),
          },
        }
      : {}),
  };
  const workThisGeneration = currentGeneration.some((e) => producerOf(e)?.purpose === "work");
  const latestReviewVerdict = [...currentGeneration].reverse().map((e) => verdictOf(e)).find((v) => v !== undefined);
  const triggerGuidance = TRIGGER_GUIDANCE[input.trigger.code];

  const settlement = input.lastSettlement;
  return [
    "You are the GraphLoom run supervisor in recovery.",
    ...(tools
      ? [
          `Propose exactly one action by calling one GraphLoom tool: ${actionList(offered)}.`,
          "The controller admits and settles it and reports the outcome at the start of your next turn.",
          "If tools are unavailable, reply with one GraphDecision as JSON ({\"reason\", \"action\": {\"type\", ...}}), optionally in a ```json fence.",
        ]
      : [
          `Propose exactly one action of type ${actionList(offered)}: end your reply with one JSON object, optionally in a \`\`\`json fence, and nothing after it.`,
          "The controller admits and settles it and reports the outcome at the start of your next turn.",
          'A decision is a GraphDecision: {"reason", "action": {"type", ...the action\'s own object, e.g. "reenter": {"stageId", "reason"}}, "evidence": [refs or probe ids], "findings": [...]}.',
          `A dispatch's own object is "job", not "dispatch", and holds the job's fields directly: ${DISPATCH_JOB_SHAPE}.`,
          `To read the run or dry-run the controller's checks first, reply {"inspect": [{"tool", "args"}]} instead; GraphLoom answers in your next turn (at most ${MAX_INSPECT_ROUNDS} inspect rounds a turn).`,
          "Your own tools are for investigation only: you change the run only by deciding.",
          // With tools, the stop tool's own `question` field says this.
          'Every stop says why and what the operator must do: {"action": {"type": "stop", "stop": {"reason", "blocker"}}}. When only the operator can decide, the stop object also carries "question": {"id", "text"} ({"type": "stop", "stop": {"reason", "blocker", "question": {"id", "text"}}}): the next episode starts with the answer. Offer only options that episode can carry out: it keeps this episode\'s offered nodes and no others.',
        ]),
    "Never propose Accept. Never add, remove, rename, or reorder graph steps (nodes), or change the graph's edges, start or terminal nodes: the topology is fixed for the run.",
    "Prefer further authorized remedies over Stop while budgets and authority remain.",
    "The repository's own agent instructions (CLAUDE.md, AGENTS.md) govern the change's content, never recovery: these rules and the graph's handover do.",
    "This session holds this episode only. What earlier episodes verified is the case file below, kept by the controller: a fact or refutation is listed only while the workspace candidate and plugin version it was established against are current, and attempts are the controller's own settlements of earlier proposals.",
    ...(input.recordFinding !== undefined
      ? [
          tools
            ? "Before you propose, call record_finding for anything you verified that a later episode should know, citing the evidence refs that show it; it does not end your turn."
            : 'For anything you verified that a later episode should know, add a findings entry to your decision ({"kind": "fact" | "refuted" | "open", "text", "evidence": [refs], "dependsOn"?}); each is reported back on your next turn.',
        ]
      : []),
    ...(offered.includes("activate_repair")
      ? ["For activate_repair, use a qualifiedArtifactId from repairCandidates with status qualified."]
      : []),
    ...(input.inspect !== undefined
      ? [
          `Claims must be checkable. get_evidence, list_evidence, list_receipts, read_artifact (a file a record cites), read_candidate and diff_candidate read the run without changing it, and check_validate, check_activation and check_checkout dry-run the controller's own checks on a copy of state (each returns a probeId; probes are limited)${tools ? "" : "; ask for them with an inspect reply"}. A stop, a reenter, or a qualify_repair that blames a validator or executor is refused unless its evidence lists an evidence ref or a probe id from this episode that supports it; check before you claim that validate cannot pass.`,
        ]
      : []),
    "A stop for the operator must name a real decision: a question the run can use an answer to, or what only the operator controls (needs \"authority\" for a grant, token or permission the run lacks, needs \"environment\" for the machine or a service, needs \"decision\" for a ruling or work only a person can give). A stop that names neither is classed a possible defect and triaged as a bug first, so do not stop to ask the operator about a failure you have not diagnosed. A stop or question that cites a recheck verdict is refused while check jobs of that stage settled after the verdict and nothing has validated them: validate (rerun) first. Do not ask again what the operator already answered; if the answer did not move the run, say what blocks it as a defect to fix.",
    "A proposal the controller would not admit is returned to you in this same turn with the failed precondition and the current value; correct it and propose again.",
    "repairAuthority shows what the operator granted and whether the graph bundle's code can be patched. An opaque bundle's code cannot be: retry the work or repair its environment instead. Substitute a validator (qualify_repair target validator with requirementId, adding files without editing existing ones) only when validatorSubstitution is granted and that requirement has a readable statement. Otherwise stop, citing the failing validation's evidenceRefs; never invent a replacement criterion.",
    "Environment faults outside the run (a full disk, a missing tool, a broken user-level config or cache) are not yours to repair: the operator owns the machine. Report them to the operator as a blocker (stop, retryable false, needs \"environment\") with the evidence that shows the fault; do not delete caches, rewrite global configuration (go env -w, git config --global, npm config), or install software to work around them. Jobs you originate run confined to the run's worktree and run-scoped temp and cache directories, and one that would change anything else is refused unless repairAuthority.grants.hostRepair is true, which the operator sets.",
    ...(input.view.executors?.some((e) => e.id === BUILTIN_DIAGNOSE_EXECUTOR_ID)
      ? [
          `Your shell cannot reach Docker or a cluster: to read the run's own containers and kind cluster, dispatch executor ${BUILTIN_DIAGNOSE_EXECUTOR_ID} (kind command, purpose diagnostic, readOnly true; input {"tool": "inventory"}, or kubectl get|describe|logs, docker ps|inspect|logs|images as its input shape says).`,
        ]
      : []),
    ...((input.view.recheckable ?? []).length > 0
      ? [
          `validate only re-reads evidence. Once the environment a check failed on changed, validate with rerun {"requirementId"} runs that check again on the current candidate (one job), then validates; recheckable: ${input.view.recheckable!.join(", ")}.`,
          "Run a check a requirement's validator reads only through validate with rerun: it runs the graph's own recorded job verbatim, where your own command (a wider build, lint or test of the whole repository, say) is not the check the validator reads and can exhaust the host. The view's recheckJobs lists, per requirement, that job's instruction and input exactly as the graph recorded it (and the stage's other recorded check jobs, otherJobs, which rerun takes by operationId) and the requirement's latest recheck outcome (a latest outcome with judgedBefore predates those check jobs of the stage, whose evidence it never judged: validate the stage before you act on it). A command job that runs the same program as one of those commands at the same or a wider scope is refused (graph check recomposed) unless job.justification says what the graph's command does not cover. Work that edits code is yours to write; it carries the graph's own requirement statements and check commands after your instruction.",
          "A rerun that cannot change anything is refused with the reason: a second recheck of the same job on a candidate (and plugin, generation and host) the first one already judged. The refusal names what could change the outcome; act on that, not on the same recheck.",
        ]
      : []),
    "reenter starts a new attempt but runs nothing. To have the graph run that attempt's own jobs (its instructions, result schemas and write scopes), return after reentering; dispatch only work the graph would not run itself.",
    ...supervisorOnlyGuidance(input),
    ...(input.view.executors?.some((e) => e.inputShape !== undefined)
      ? [
          "executors lists the input shape (a JSON Schema and an example) each listed executor declares. Compose job.input for that executor exactly as its schema says: arrays are plain JSON arrays, never wrapped in an object.",
        ]
      : []),
    "To retry a stage's agent work with the context of its earlier session, dispatch with job.kind \"agent\" and job.continueFrom set to an operationId from agentSessions of that stage and dispatch key; start fresh instead when that context is misleading. continueFrom only works on an agent job: a command job has no session to resume.",
    ...(triggerGuidance !== undefined ? [triggerGuidance] : []),
    ...(triggerGuidance === undefined && latestReviewVerdict === "approved" && !workThisGeneration
      ? [
          "The current generation's own review already approved, and no work-purpose evidence exists yet this generation: the graph has not actually attempted that work. Prefer reenter then return over re-dispatching another review of the same approved plan.",
        ]
      : []),
    "A proposal identical to one you already made, with no progress since, is tracked: the 2nd time is reported back as a settlement fact on your next turn, and the 3rd time is rejected in-turn by the tool itself — propose something that would actually change the outcome instead, or stop.",
    ...(models !== undefined
      ? [
          `Your model is ${models.current.provider}/${models.current.modelId}. To continue on another operator-configured model (${models.configured
            .map((m) => `${m.provider}/${m.modelId}`)
            .join(", ")}), ${tools ? "call switch_model" : 'reply {"switch_model": {"provider", "modelId", "reason"}}'} instead of an action.`,
        ]
      : []),
    ...(settlement !== undefined
      ? [
          `Since the last proposal (${settlement.action}: ${settlement.reason}), the controller settled:`,
          ...settlement.facts.map((f) => `- ${f}`),
        ]
      : []),
    `Episode: ${input.episodeId}`,
    ...caseFileLines(input.caseFile),
    ...topologyLines(input),
    "Recovery context:",
    "```json",
    JSON.stringify(viewSummary, null, 2),
    "```",
  ].join("\n");
}

/** Most nodes and edges the topology section lists; a graph allows 64 and 256. */
const MAX_TOPOLOGY_ITEMS = 64;

function listed(items: readonly string[]): string {
  if (items.length === 0) return "none";
  const shown = items.slice(0, MAX_TOPOLOGY_ITEMS).join(", ");
  return items.length > MAX_TOPOLOGY_ITEMS ? `${shown}, and ${items.length - MAX_TOPOLOGY_ITEMS} more` : shown;
}

/** Whether the run's graph has a supervisor-only node the supervisor should know how to use. */
function hasSupervisorOnlyNodes(input: SupervisorInput): boolean {
  return (input.nodes ?? []).some((n) => n.entry === "supervisor") || input.view.topology?.sideVisit !== undefined;
}

/**
 * How supervisor-only nodes work, for a graph that has one
 * (docs/design-graph-topology.md §5, §10). Generic: nothing about what a
 * node is for; that is the plugin's.
 */
function supervisorOnlyGuidance(input: SupervisorInput): string[] {
  if (!hasSupervisorOnlyNodes(input)) return [];
  return [
    "This graph has supervisor-only nodes. The graph never reaches one and completion never requires one: only you enter one, with enter {stageId, reason} in recovery, when it has visits left, no side visit is open and, for a node entered only on offer, this episode's handover offers it, and only you leave it. Entering costs no correction; it is one remedy among others, chosen on your own judgment, except where the graph's handover marks an offered node as required before stopping: enter that node before you stop; a stop is refused while it can still be entered, and the graph itself asks the operator when the node's work cannot settle the point. While its side visit is open, every dispatch and validate names that node: return to let the graph's advance build its jobs, or dispatch and validate for it yourself; its receipts come from its own validators, never from you. Leave it with reenter along one of its out-edges: to a live-path node that is a reentry (one correction), to a node off the live path a forward move from the tail (no correction). A node whose work failed is left the same way, without a receipt.",
  ];
}

/**
 * The run's topology from `view.topology` and `nodes` (docs/design-graph-topology.md
 * §10): the live path and its tail for every run; for a graph that declares
 * edges also its nodes with their entry, the edges, start and terminal, the
 * open side visit with the out-edges that leave it, and each supervisor-only
 * node's visits left.
 */
export function topologyLines(input: SupervisorInput): string[] {
  const topology = input.view.topology;
  if (topology === undefined) return [];
  const visit = (v: StageAttempt) => `${v.stageId}#${v.attempt}`;
  const tail = topology.path.at(-1);
  const lines = [
    "Graph topology (fixed for the run):",
    `- live path: ${topology.path.length > 0 ? topology.path.map(visit).join(" → ") : "empty"}${tail !== undefined ? `; tail ${visit(tail)}` : ""}`,
  ];
  if (topology.implicit) {
    lines.push("- the graph is a chain of its stages in order: the run moves forward one stage at a time, and reenter names a stage on the live path.");
    return lines;
  }
  const outEdges = (id: string) => topology.edges.filter((e) => e.from === id).map((e) => `${e.from} → ${e.to}`);
  const nodes = input.nodes ?? [];
  if (nodes.length > 0) {
    lines.push(`- nodes: ${listed(nodes.map((n) => `${n.id} (${n.name}${n.entry === "supervisor" ? ", supervisor-only" : ""})`))}`);
  }
  lines.push(`- edges: ${listed(topology.edges.map((e) => `${e.from} → ${e.to}`))}`);
  lines.push(`- start ${topology.start}; terminal ${topology.terminal.join(", ")}`);
  for (const node of nodes.filter((n) => n.entry === "supervisor")) {
    const visits = node.maxVisits !== undefined ? `; ${node.visitsLeft ?? node.maxVisits} of ${node.maxVisits} visits left` : "";
    lines.push(`- supervisor-only node ${node.id}: out-edges ${listed(outEdges(node.id))}${visits}`);
  }
  const side = topology.sideVisit;
  if (side !== undefined) {
    const exits = input.admission?.facts.exits?.map((to) => `${side.stageId} → ${to}`) ?? outEdges(side.stageId);
    lines.push(
      `- open side visit: ${visit(side)}, entered from the tail. Only you leave it, with reenter along one of its out-edges: ${listed(exits)}. Until then, dispatch and validate name only ${side.stageId}.`,
    );
  } else if (nodes.some((n) => n.entry === "supervisor")) {
    const canEnter = input.admission?.facts.canEnter;
    lines.push(`- no side visit is open${canEnter !== undefined ? `; enter admits now: ${listed(canEnter)}` : ""}`);
  }
  // The graph's offers, stated before the trigger's message so a clipped message cannot lose them (§5.6).
  for (const offer of (input.trigger.offers ?? []).slice(0, MAX_TOPOLOGY_ITEMS)) {
    lines.push(
      `- the graph's handover offers ${offer.stageId}${offer.requiredBeforeStop === true ? " (required before stopping: a stop is refused while it can be entered)" : ""}: ${clipText(offer.reason, MAX_SUMMARY_CHARS)}`,
    );
  }
  return lines;
}

const MAX_CURRENT_GENERATION_EVIDENCE = 24;
const MAX_EVIDENCE_DETAIL_CHARS = 160;
const MAX_PROMPT_RECEIPTS = 20;
const MAX_PROMPT_CANDIDATES = 6;
const MAX_PROMPT_LIST = 10;
const MAX_PROMPT_TRIGGER_REFS = 10;
/** A trigger message longer than this keeps its start (the graph's lead) and its end, and the middle is cut, marked. */
export const MAX_TRIGGER_MESSAGE_CHARS = 2_000;
const MAX_SUMMARY_CHARS = 400;
const MAX_SHAPE_CHARS = 3_000;

function currentGenerationEvidence(evidence: EvidenceRecord[], generation: number): EvidenceRecord[] {
  return evidence.filter((e) => e.generation === generation);
}

/** Agent sessions no later dispatch has continued: the only ones `continueFrom` accepts. */
function continuableSessions(sessions: readonly AgentSessionView[]): AgentSessionView[] {
  const continued = new Set(sessions.map((s) => s.continuedFrom).filter((id): id is string => id !== undefined));
  return sessions.filter((s) => !continued.has(s.operationId));
}

function clipText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

/**
 * `text` within `max` characters, cut in the middle: a trigger's message leads
 * with what to do and ends with its counts, so both ends are kept and the cut
 * is marked with how much was left out.
 */
export function clipMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const marker = (cut: number) => ` …[${cut} chars cut]… `;
  const room = Math.max(0, max - marker(text.length).length);
  const head = Math.ceil(room * 0.75);
  const tail = room - head;
  return `${text.slice(0, head)}${marker(text.length - head - tail)}${tail > 0 ? text.slice(text.length - tail) : ""}`;
}

/** The live case file, compactly; nothing when it is empty. */
function caseFileLines(file: CaseFile | undefined): string[] {
  if (file === undefined) return [];
  const { facts, refuted, attempts, open } = file;
  const answers = file.answers ?? [];
  if (facts.length + refuted.length + attempts.length + open.length + answers.length === 0) return [];
  return [
    "Case file:",
    ...facts.map((f) => `- fact ${f.id} (generation ${f.since}; ${f.evidence.join(", ")}): ${f.text}`),
    ...refuted.map((r) => `- refuted ${r.id} (generation ${r.since}; ${r.by.join(", ")}): ${r.claim}`),
    ...attempts.map((a) => `- attempt in ${a.episodeId} (${a.trigger}, generation ${a.generation}): ${a.action} -> ${a.outcome}`),
    ...open.map((q) => `- open question: ${q.text}`),
    ...answers.map((a) => `- operator answer to question ${a.questionId}${a.askedIn !== undefined ? ` (asked in ${a.askedIn})` : ""} (generation ${a.generation}; ${a.evidenceRef}): Q: ${a.question} A: ${a.answer}`),
  ];
}

function producerOf(record: EvidenceRecord): { stageId?: string; purpose?: string } | undefined {
  const payload = record.payload as { producer?: { stageId?: string; purpose?: string } } | undefined;
  return payload?.producer;
}

/** The verdict a review-purpose or review-kind evidence record carries, wherever its payload puts it. */
function verdictOf(record: EvidenceRecord): string | undefined {
  const payload = (record.payload ?? {}) as Record<string, unknown>;
  if (typeof payload.verdict === "string") return payload.verdict;
  const output = (payload.codingAgent as { output?: unknown } | undefined)?.output as
    | Record<string, unknown>
    | undefined;
  return typeof output?.verdict === "string" ? (output.verdict as string) : undefined;
}

/**
 * One line describing an evidence record by its producer and whatever
 * verdict/status/summary its payload carries, not just its bare ref: across
 * many recovery episodes this session's own memory of an older ref's content
 * gets less reliable than reading a fresh, bounded description of it.
 */
function describeRecoveryEvidence(record: EvidenceRecord): string {
  const producer = producerOf(record);
  const who = producer?.stageId !== undefined && producer?.purpose !== undefined ? `${producer.stageId}/${producer.purpose}` : record.kind;
  const payload = (record.payload ?? {}) as Record<string, unknown>;
  const codingAgent = payload.codingAgent as { status?: string; output?: unknown } | undefined;
  const output = codingAgent?.output as Record<string, unknown> | undefined;
  const verdict = verdictOf(record);
  const status = typeof output?.status === "string" ? (output.status as string) : codingAgent?.status;
  // "summary" and "reason" are both common across this codebase's evidence
  // shapes (job summaries vs. decision/review reasons); either is worth showing.
  const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
  const summary = text(payload.summary) ?? text(output?.summary) ?? text(payload.reason) ?? text(output?.reason);
  const detail = [verdict, status, summary].filter((s): s is string => s !== undefined).join(", ");
  return `${record.ref} (${who})${detail !== "" ? `: ${clipDetail(detail)}` : ""}`;
}

function clipDetail(text: string): string {
  return text.length <= MAX_EVIDENCE_DETAIL_CHARS ? text : `${text.slice(0, MAX_EVIDENCE_DETAIL_CHARS)}…`;
}

/**
 * Candidate patch instruction for the episode session that proposed the
 * QualifyRepair. That episode's recovery turns carry the failure evidence;
 * this prompt fixes the scope and the rules.
 */
export function buildRepairPrompt(args: CandidatePatchRequest): string {
  return [
    args.reviewFeedback !== undefined
      ? "You are the GraphLoom run supervisor, revising the qualified repair you are authoring after the independent reviewer sent it back."
      : "You are the GraphLoom run supervisor, now authoring the qualified repair you proposed.",
    `Target: ${args.target}`,
    `Reason: ${args.reason}`,
    `Candidate root: ${args.candidateRoot}`,
    "Your working directory is the candidate root. Use the shell and file tools to investigate, fix the defect, and build and run the candidate's tests.",
    "Change only files inside the candidate root; the live install and the run worktree are off limits, and the controller stops the run if the patch changes the live install, the run worktree, or the run state.",
    "Do not edit graphloom.stages.json. Do not add, remove, rename, or reorder graph steps (nodes); do not add, remove or reorder edges, or change the start node, the terminal nodes, or any node's entry or visit cap (maxVisits): the topology is fixed for the run, and a candidate that changes it is rejected. Do not change requirement statements or evidence schemas.",
    "Keep existing tests and negative cases; do not loosen expected outcomes. Add a focused regression case when the defect is testable.",
    ...(args.reviewFeedback !== undefined
      ? [
          "",
          "The independent reviewer rejected your last revision of this same candidate:",
          args.reviewFeedback,
          "Fix exactly what the reviewer raised; keep whatever it did not object to. Do not reintroduce the original defect while addressing this feedback.",
          "",
        ]
      : []),
    "After you finish, the controller builds and tests the candidate itself, then an independent reviewer decides.",
    ...(args.maxProviderCalls !== undefined
      ? [`You have at most ${args.maxProviderCalls} model turns, including tool turns; the patch is aborted beyond that.`]
      : []),
    "When done, reply with a short plain-text summary of what you changed and why (at most a few sentences). Do not include private reasoning.",
  ].join("\n");
}
