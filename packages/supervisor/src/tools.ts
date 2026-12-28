// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import path from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { ACTION_SPEC_KEYS, assertGraphDecision, stableHash, type AgentSessionView, type ExecutorView, type GraphAction } from "@graphloom/sdk";
import { normalizationNote, normalizeJobInput } from "./item-arrays.js";
import type {
  AdmissionFacts,
  ArtifactPage,
  EvidenceFilter,
  ModelRef,
  SupervisorAdmission,
  SupervisorInput,
  SupervisorInspection,
  SupervisorProposal,
  SupervisorRejection,
} from "./types.js";

/**
 * GraphLoom-owned admission tools. Each proposes one controller action; the
 * controller admits and settles it, and reports the outcome on the next turn.
 * Pi's own bash/edit/write stay disabled while deciding.
 */
export const GRAPHLOOM_SUPERVISOR_ACTIONS = [
  "dispatch",
  "observe",
  "validate",
  "reenter",
  "enter",
  "qualify_repair",
  "activate_repair",
  "return",
  "stop",
] as const;

export type GraphLoomSupervisorAction = (typeof GRAPHLOOM_SUPERVISOR_ACTIONS)[number];

export const SWITCH_MODEL_TOOL = "switch_model";

/** Adds to the controller's case file; unlike the action tools it does not end the turn. */
export const RECORD_FINDING_TOOL = "record_finding";

/** Read-only evidence tools and dry-run probes; none ends the turn or changes the run. */
export const INSPECTION_TOOL_NAMES = [
  "get_evidence",
  "list_evidence",
  "list_receipts",
  "read_candidate",
  "diff_candidate",
  "check_validate",
  "check_activation",
  "check_checkout",
  "read_artifact",
] as const;

/** Upper bound of one inspection tool's reply, so a large payload never floods the session. */
const MAX_INSPECTION_CHARS = 8_000;
const MAX_LISTED = 50;

interface ActionTool {
  specKey: string;
  description: string;
  spec: Record<string, unknown>;
}

const STRING = { type: "string" };
const STRINGS = { type: "array", items: STRING };
const EVIDENCE_REFS = { ...STRINGS, description: "Evidence refs that support this action." };

/** JSON Schema for one action spec; extra fields pass through to controller admission. */
function spec(
  required: Record<string, unknown>,
  optional: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: "object",
    required: Object.keys(required),
    properties: { ...required, ...optional },
    additionalProperties: true,
  };
}

const ACTION_TOOLS: Record<GraphLoomSupervisorAction, ActionTool> = {
  dispatch: {
    specKey: "job",
    description:
      "Run one job for the current stage. You write its instruction for this trial. Work jobs need a writeScope. A job that changes nothing sets readOnly true (a read-only harness such as codex runs only those). An agent job whose result the graph reads names the stage's result contract in resultSchema. Executor graphloom.diagnose/run (kind command, purpose diagnostic, readOnly true) reads the run's own Docker containers and kind cluster where your shell cannot.",
    spec: spec(
      {
        stageId: STRING,
        kind: { type: "string", enum: ["agent", "command"] },
        purpose: { type: "string", enum: ["work", "check", "review", "repair", "diagnostic"] },
        instruction: STRING,
      },
      {
        writeScope: STRINGS,
        readOnly: { type: "boolean" },
        justification: {
          type: "string",
          description:
            "A command job that runs the same program as a command of a recorded graph check, at the same or a wider scope, is refused; rerun the graph's own job with validate rerun instead. Say here what that command does not cover to dispatch yours anyway.",
        },
        executor: spec({ id: STRING }, { version: STRING }),
        input: {
          description:
            "Bounded JSON input for the pinned executor, shaped as that executor's inputShape in the prompt's executors list. A refusal reports the failing field and the declared shape.",
        },
        continueFrom: {
          type: "string",
          description:
            "An operationId from agentSessions for this stage and dispatch key: the agent resumes that session with its earlier context. Omit to start fresh.",
        },
        resultSchema: {
          type: "string",
          description:
            "For an agent job: the name of a result contract the plugin declared, as the graph's own job for this stage carries it (its evidence records it as resultSchema). The agent's result is then constrained to and validated against that contract, and the graph reads it as it reads its own job's. Without it the agent's final message is recorded only as text, which a graph expecting a contract cannot read.",
        },
      },
    ),
  },
  observe: {
    specKey: "observe",
    description: "Record worktree evidence. paths are relative to the run worktree.",
    spec: spec({}, { paths: STRINGS, includeWorkspaceManifest: { type: "boolean" } }),
  },
  validate: {
    specKey: "validate",
    description:
      "Evaluate a stage's requirements against current evidence. A plain validate only re-reads recorded evidence; with rerun it first runs again, unchanged and on the current candidate, the read-only command job of this stage that produced the named requirement's evidence (one job), then validates the stage on what that run records.",
    spec: spec(
      { stageId: STRING },
      {
        requirementIds: STRINGS,
        rerun: {
          type: "object",
          description:
            "Run the requirement's check again first (after an environment fix, say): a re-execution within the stage, charged as a job. Refused when no read-only command job of the stage has settled in this run.",
          properties: {
            requirementId: STRING,
            operationId: {
              type: "string",
              description: "Which recorded check job of the stage to run, from the view's recheckJobs (its operationId or an otherJobs entry's). Omit for the newest one.",
            },
          },
          required: ["requirementId"],
          additionalProperties: false,
        },
      },
    ),
  },
  reenter: {
    specKey: "reenter",
    description:
      "Start a new attempt of a stage on the live path (one correction). While a supervisor-only node's side visit is open, this is how you leave it, along one of its out-edges: to a live-path node it is a reentry, to a node off the live path a forward move from the tail (no correction).",
    spec: spec({ stageId: STRING, reason: STRING }, { evidenceRefs: EVIDENCE_REFS }),
  },
  enter: {
    specKey: "enter",
    description:
      "Open a side visit of a supervisor-only node (one listed in canEnter): the graph never reaches it, only you enter and leave it. No correction. Its work and validation then run for it; leave it with reenter along one of its out-edges.",
    spec: spec({ stageId: STRING, reason: STRING }, { evidenceRefs: EVIDENCE_REFS }),
  },
  qualify_repair: {
    specKey: "qualify",
    description:
      "Copy and patch a plugin, validator, or executor package, then qualify it through preflight and independent review. Target environment instead re-pins the environment declaration's pinned files that changed in the pinned base to their observed digests, admitted only when the environment checks then pass (no patch, no activation).",
    spec: spec(
      { target: { type: "string", enum: ["plugin", "validator", "executor", "environment"] }, reason: STRING },
      {
        executorId: { ...STRING, description: "Required when target is executor." },
        requirementId: {
          ...STRING,
          description: "The disputed requirement. Required to substitute a validator on an opaque bundle.",
        },
        evidenceRefs: EVIDENCE_REFS,
      },
    ),
  },
  activate_repair: {
    specKey: "activate",
    description: "Activate a qualified repair candidate for this run.",
    spec: spec({ qualifiedArtifactId: STRING, reason: STRING }),
  },
  return: {
    specKey: "return",
    description: "Hand control back to the graph. Stages are not accepted by returning.",
    spec: spec({ summary: STRING }, { evidenceRefs: EVIDENCE_REFS }),
  },
  stop: {
    specKey: "stop",
    description: "Stop the run. Prefer other authorized remedies while budget and authority remain.",
    spec: spec(
      { reason: STRING, blocker: STRING },
      {
        evidenceRefs: EVIDENCE_REFS,
        retryable: {
          type: "boolean",
          description:
            "Whether an operator's resume should retry (default true). false only for a blocker no retry can clear: a resume then reports the same blocker until the plugin, the workspace change or a budget changes.",
        },
        needs: {
          type: "string",
          enum: ["authority", "environment", "decision"],
          description:
            "What only the operator controls, when you stop without a question: authority (a grant, token or permission the run lacks) environment (the task, config, machine or a service the run depends on, which the operator must fix) or decision (a ruling or work only a person can give). A stop that asks no question and names neither is classed a possible defect, shown to the operator as a bug to triage first, so say what the operator must change.",
        },
        question: {
          type: "object",
          description:
            "A decision only the operator can make, asked as a question: the run waits for the operator's answer (resume --answer <id> --text <answer>), and the next episode starts with the question and the answer, from the run's existing state and receipts. Ask only when no other remedy remains (an offered node such as an arbiter comes first). id: [a-z][a-z0-9-]{0,31}, not an approval's id; text: self-contained, naming the options the evidence leaves (at most 2000 characters). Offer only options the next episode can carry out with its remedies: it keeps this episode's offered nodes and no others, so never offer entering a node this episode was not offered.",
          properties: { id: STRING, text: STRING },
          required: ["id", "text"],
          additionalProperties: false,
        },
      },
    ),
  },
};

const SUBMITTED =
  "Submitted to the GraphLoom controller. Its outcome is reported at the start of your next turn.";

export interface AdmissionToolbox {
  tools: ToolDefinition[];
  /** The action tools offered this turn, in prompt order. */
  offered: GraphLoomSupervisorAction[];
  /** The proposal a tool accepted this turn, if any. */
  proposal(): SupervisorProposal | undefined;
  /** The controller's last rejection, once it ended the turn (`remaining: 0`). */
  exhausted(): SupervisorRejection | undefined;
}

/**
 * The action tools whose preconditions can hold in this state. Narrowing only
 * saves wasted turns; the controller's admission stays the authority.
 */
export function offeredActions(facts?: AdmissionFacts): GraphLoomSupervisorAction[] {
  if (facts === undefined) return [...GRAPHLOOM_SUPERVISOR_ACTIONS];
  return GRAPHLOOM_SUPERVISOR_ACTIONS.filter((action) => {
    if (action === "activate_repair") return facts.qualifiedArtifactIds.length > 0;
    if (action === "qualify_repair") return facts.canQualify;
    if (action === "return") return facts.inRecovery;
    if (action === "enter") return (facts.canEnter ?? []).length > 0;
    return true;
  });
}

export interface ContinuationJob {
  stageId?: unknown;
  kind?: unknown;
  purpose?: unknown;
  jobId?: unknown;
  executor?: { id?: unknown };
  continueFrom?: unknown;
}

/** Mirrors packages/controller/src/agent-sessions.ts's dispatchKey, pure and duplicable: supervisor depends only on @graphloom/sdk, not controller. */
function dispatchKey(job: ContinuationJob, fallbackExecutorId?: string): string {
  if (typeof job.jobId === "string") return job.jobId;
  const pinnedId = typeof job.executor?.id === "string" ? job.executor.id : fallbackExecutorId ?? String(job.kind);
  return `${String(job.purpose)}:${pinnedId}`;
}

/** The stage an action concerns, for keys and repeat-detection; `undefined` for a stage-less action type. */
function stageForAction(action: GraphAction): string | undefined {
  switch (action.type) {
    case "dispatch":
      return action.job.stageId;
    case "validate":
      return action.validate.stageId;
    case "reenter":
      return action.reenter.stageId;
    case "enter":
      return action.enter.stageId;
    default:
      return undefined;
  }
}

/** The action's own spec, with its free text (`reason`, and a dispatch's `instruction`) stripped before hashing. */
function specForHash(action: GraphAction): unknown {
  const key = ACTION_SPEC_KEYS[action.type]!;
  const spec = (action as unknown as Record<string, unknown>)[key];
  if (spec === null || typeof spec !== "object") return spec;
  const { reason: _reason, instruction: _instruction, ...rest } = spec as Record<string, unknown>;
  return rest;
}

/**
 * Mirrors packages/controller/src/escalation.ts's supervisorProposalKey,
 * byte-for-byte: both call the same promoted @graphloom/sdk stableHash, so
 * there is nothing left to diverge the way a hand-duplicated canonicalizer
 * could. Exported so tests can precompute the key for a known action.
 */
export function supervisorProposalKey(triggerCode: string, action: GraphAction): string {
  return stableHash([triggerCode, stageForAction(action) ?? null, action.type, specForHash(action)]);
}

/**
 * Same checks as the controller's continuationRefusal, run before admission so
 * a bad continueFrom is rejected in-turn like any other malformed job, rather
 * than reaching the controller and hard-stopping the run with no recovery.
 */
const JOB_KINDS = ["agent", "command"] as const;
const JOB_PURPOSES = ["work", "check", "review", "repair", "diagnostic", "verify"] as const;

/** A dispatch's job as the controller reads it, for a refusal that teaches it. */
export const DISPATCH_JOB_SHAPE =
  '{"type": "dispatch", "job": {"stageId", "kind": "agent" | "command", "purpose": "work" | "check" | "review" | "repair" | "diagnostic", "instruction", "writeScope": [...] (work), "readOnly"? (true for a job that changes nothing), "executor": {"id"} and "input" (a pinned executor), "resultSchema"? (an agent job: the stage\'s declared result contract), "continueFrom"?}}';

/**
 * The fields every job carries, checked before anything reads them: without
 * this, a job missing its kind reaches the controller's executor pinning and
 * comes back as "unsupported job kind: undefined", which names neither the
 * missing field nor where it goes.
 */
export function jobShapeRefusal(job: unknown): string | undefined {
  if (job === null || typeof job !== "object" || Array.isArray(job)) return `a dispatch needs a job object: ${DISPATCH_JOB_SHAPE}`;
  const fields = job as Record<string, unknown>;
  const problems: string[] = [];
  const nested = ["job", "dispatch"].filter((key) => fields[key] !== null && typeof fields[key] === "object");
  if (nested.length > 0) problems.push(`the job's own fields go directly in the action's "job", not in a nested ${nested.map((k) => `"${k}"`).join(" or ")} object`);
  if (typeof fields.stageId !== "string" || fields.stageId === "") problems.push("job.stageId is missing: name the stage the job runs for");
  if (!(JOB_KINDS as readonly unknown[]).includes(fields.kind)) {
    problems.push(`job.kind is ${fields.kind === undefined ? "missing" : JSON.stringify(fields.kind)}: it must be "agent" or "command"`);
  }
  if (!(JOB_PURPOSES as readonly unknown[]).includes(fields.purpose)) {
    problems.push(`job.purpose is ${fields.purpose === undefined ? "missing" : JSON.stringify(fields.purpose)}: it must be one of ${JOB_PURPOSES.map((p) => `"${p}"`).join(", ")}`);
  }
  if (typeof fields.instruction !== "string" || fields.instruction.trim() === "") problems.push("job.instruction is missing: say what the job does");
  return problems.length === 0 ? undefined : `${problems.join("; ")}. A dispatch is ${DISPATCH_JOB_SHAPE}`;
}

/** Mutable work must declare where it may write; the controller hard-stops the run on this, with no recovery. */
export function writeScopeRefusal(job: { purpose?: unknown; readOnly?: unknown; writeScope?: unknown }): string | undefined {
  if (job.purpose !== "work" || job.readOnly === true) return undefined;
  if (Array.isArray(job.writeScope) && job.writeScope.length > 0) return undefined;
  return "a work job needs a non-empty writeScope; to rerun the graph's own step, reenter the stage instead";
}

/** An observe path outside the run worktree; the controller hard-stops the run on this too. */
export function escapingObservePath(paths: unknown): string | undefined {
  if (!Array.isArray(paths)) return undefined;
  return paths.find((p) => typeof p === "string" && (path.isAbsolute(p) || p.split(/[/\\]/).includes("..")));
}

export function continuationRefusal(
  job: ContinuationJob,
  agentSessions: readonly AgentSessionView[],
  generation: number,
): string | undefined {
  const from = job.continueFrom;
  if (typeof from !== "string") return undefined;
  if (job.kind !== "agent") {
    return `only agent jobs carry sessions; set kind to "agent" to continue ${from}, or omit continueFrom for a ${String(job.kind)} job`;
  }
  const record = agentSessions.find((r) => r.operationId === from);
  if (record === undefined) {
    return `no agent session was recorded for operation ${from}`;
  }
  if (record.stageId !== job.stageId) {
    return `operation ${from} ran stage ${record.stageId}, not ${String(job.stageId)}`;
  }
  // A job that does not name its own executor inherits the session's: continuing
  // a session means using the executor that session already ran on, and the
  // supervisor cannot otherwise predict a run's own executor-catalog overrides
  // (RunView exposes no such catalog) the way the controller's own pinning does.
  const key = dispatchKey(job, record.executorId);
  if (record.dispatchKey !== key) {
    return `operation ${from} has dispatch key ${record.dispatchKey}, not ${key}`;
  }
  if (record.generation > generation) {
    return `operation ${from} was recorded by a later generation (${record.generation} > ${generation})`;
  }
  const successor = agentSessions.find((r) => r.continuedFrom === from);
  if (successor !== undefined) {
    return `operation ${from} was already continued by ${successor.operationId}; continue from that one`;
  }
  return undefined;
}

/**
 * Build the admission tools for one supervisor turn. The first admissible
 * call ends the turn; invalid arguments, and a proposal the controller's
 * pre-admission check refuses, return an error the model can correct.
 */
export function createAdmissionTools(
  configured: readonly ModelRef[],
  agentSessions: readonly AgentSessionView[] = [],
  generation = 0,
  triggerCode?: string,
  repeatedProposals: Record<string, { count: number }> = {},
  admission?: SupervisorAdmission,
  recordFinding?: SupervisorInput["recordFinding"],
  inspect?: SupervisorInspection,
  executors?: readonly ExecutorView[],
): AdmissionToolbox {
  let proposal: SupervisorProposal | undefined;
  let exhausted: SupervisorRejection | undefined;
  const offered = offeredActions(admission?.facts);

  const accept = (next: SupervisorProposal, note?: string) => {
    proposal = next;
    return { content: [{ type: "text" as const, text: note === undefined ? SUBMITTED : `${SUBMITTED} ${note}` }], details: undefined, terminate: true };
  };
  const reject = (message: string) => ({
    content: [{ type: "text" as const, text: `Rejected: ${message}. Call one tool with corrected arguments.` }],
    details: undefined,
  });
  // A second call in the same batch must not keep the turn going after a proposal.
  const duplicate = () => ({ ...reject("a proposal was already submitted this turn"), terminate: true });
  const refused = (rejection: SupervisorRejection) => {
    if (rejection.remaining > 0) return reject(rejectionText(rejection));
    exhausted = rejection;
    return {
      content: [{ type: "text" as const, text: `Rejected: ${rejectionText(rejection)}.` }],
      details: undefined,
      terminate: true,
    };
  };

  const actionTools = offered.map((action): ToolDefinition => {
    const { specKey, description, spec: specSchema } = ACTION_TOOLS[action];
    return {
      name: action,
      label: action,
      description,
      parameters: {
        type: "object",
        required: ["reason", specKey],
        properties: {
          reason: { type: "string", description: "Concise decision summary shown to the operator." },
          [specKey]: specSchema,
          evidence: {
            ...STRINGS,
            description:
              "Evidence refs and probe ids (from check_* tools this episode) that support this proposal. A stop, a reenter, or a repair blaming a validator or executor is refused without one.",
          },
        },
      } as unknown as ToolDefinition["parameters"],
      async execute(_toolCallId: string, params: Record<string, unknown>) {
        if (proposal !== undefined || exhausted !== undefined) return duplicate();
        // With a controller, a rejection found here counts toward the same
        // per-turn allowance as one the controller's check finds.
        const refuse = async (message: string) =>
          admission !== undefined ? refused(await admission.refuse(action, message)) : reject(message);
        let job = params[specKey] as
          | ({ purpose?: unknown; readOnly?: unknown; writeScope?: unknown } & ContinuationJob)
          | undefined;
        // Before any check: the model's {"item": …} array encoding, read against the executor's declared schema.
        let normalized: string[] = [];
        if (action === "dispatch" && job !== undefined && job !== null && typeof job === "object") {
          ({ job, paths: normalized } = normalizeJobInput(job, executors));
          if (normalized.length > 0) admission?.normalized?.(normalized);
        }
        if (action === "dispatch") {
          const shape = jobShapeRefusal(job);
          if (shape !== undefined) return refuse(shape);
        }
        if (action === "dispatch" && job !== undefined) {
          const scopeRefusal = writeScopeRefusal(job);
          if (scopeRefusal !== undefined) return refuse(scopeRefusal);
          const refusal = continuationRefusal(job, agentSessions, generation);
          if (refusal !== undefined) return refuse(refusal);
        }
        const paths = (params[specKey] as { paths?: unknown } | undefined)?.paths;
        const escaping = action === "observe" ? escapingObservePath(paths) : undefined;
        if (escaping !== undefined) return refuse(`observe paths are relative to the run worktree; ${escaping} is not`);
        let candidate: SupervisorProposal;
        try {
          candidate = assertGraphDecision({
            reason: params.reason,
            action: { type: action, [specKey]: action === "dispatch" ? job : params[specKey] },
            ...(params.evidence !== undefined ? { evidence: params.evidence } : {}),
          });
        } catch (err) {
          return refuse(err instanceof Error ? err.message : String(err));
        }
        if (triggerCode !== undefined) {
          const key = supervisorProposalKey(triggerCode, candidate.action);
          const already = repeatedProposals[key]?.count ?? 0;
          if (already + 1 >= 3) {
            return refuse(
              `this exact ${action} proposal would be the ${already + 1 === 3 ? "3rd" : `${already + 1}th`} time with no progress since the controller last checked; propose something that would change the outcome, or stop`,
            );
          }
        }
        const rejection = "action" in candidate ? await admission?.check(candidate) : undefined;
        if (rejection !== undefined) return refused(rejection);
        return accept(candidate, normalized.length > 0 ? normalizationNote(normalized) : undefined);
      },
    } as ToolDefinition;
  });

  const switchTool = {
    name: SWITCH_MODEL_TOOL,
    label: SWITCH_MODEL_TOOL,
    description: `Switch this supervisor session to another operator-configured model before your next turn. Configured: ${configured.map((m) => `${m.provider}/${m.modelId}`).join(", ")}.`,
    parameters: schema({
      provider: { type: "string" },
      modelId: { type: "string" },
      reason: { type: "string" },
    }),
    async execute(_toolCallId: string, params: Record<string, unknown>) {
      if (proposal !== undefined || exhausted !== undefined) return duplicate();
      const { provider, modelId, reason } = params as { provider: string; modelId: string; reason: string };
      if (!configured.some((m) => m.provider === provider && m.modelId === modelId)) {
        return reject(`${provider}/${modelId} is not an operator-configured model`);
      }
      return accept({ type: "switch_model", provider, modelId, reason });
    },
  } as ToolDefinition;

  const findingTools: ToolDefinition[] = [];
  if (recordFinding !== undefined) {
    findingTools.push({
      name: RECORD_FINDING_TOOL,
      label: RECORD_FINDING_TOOL,
      description:
        "Record what you verified for later episodes, which start without this conversation. kind fact: a statement the cited evidence shows. kind refuted: a claim the cited evidence disproves. kind open: a question left for later. The controller keeps a fact or refutation only when every evidence ref exists, and drops it once the workspace candidate or plugin version it depends on changes. Does not end your turn.",
      parameters: {
        type: "object",
        required: ["kind", "text"],
        properties: {
          kind: { type: "string", enum: ["fact", "refuted", "open"] },
          text: { type: "string", description: "The fact, the refuted claim, or the question, in one sentence." },
          evidence: { ...STRINGS, description: "Evidence refs from the run view that show it. Required for fact and refuted." },
          dependsOn: {
            type: "array",
            items: { type: "string", enum: ["candidate", "plugin"] },
            description:
              "What it holds only for: the current workspace candidate, the active plugin version, or both (the default). [] for facts about the task itself.",
          },
        },
      } as unknown as ToolDefinition["parameters"],
      async execute(_toolCallId: string, params: Record<string, unknown>) {
        const outcome = await recordFinding(params as unknown as Parameters<typeof recordFinding>[0]);
        const text = outcome.kept
          ? `Kept${outcome.id !== undefined ? ` as ${outcome.id}` : ""}.`
          : `Not kept: ${outcome.reason ?? "refused"}.`;
        return { content: [{ type: "text" as const, text }], details: undefined };
      },
    } as ToolDefinition);
  }

  const inspectionTools = inspect !== undefined ? createInspectionTools(inspect) : [];

  return {
    tools: [...actionTools, switchTool, ...findingTools, ...inspectionTools],
    offered,
    proposal: () => proposal,
    exhausted: () => exhausted,
  };
}

function boundedText(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return text.length <= MAX_INSPECTION_CHARS
    ? text
    : `${text.slice(0, MAX_INSPECTION_CHARS)}\n[truncated: ${text.length - MAX_INSPECTION_CHARS} more characters]`;
}

/** Read-only tools over the controller's inspection port; each returns bounded text and never ends the turn. */
function createInspectionTools(inspect: SupervisorInspection): ToolDefinition[] {
  const text = (value: unknown) => ({ content: [{ type: "text" as const, text: boundedText(value) }], details: undefined });
  const guarded =
    (run: (params: Record<string, unknown>, signal?: AbortSignal) => unknown | Promise<unknown>) =>
    async (_toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal) => {
      try {
        return text(await run(params, signal));
      } catch (err) {
        return text(`Error: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
  const tool = (
    name: (typeof INSPECTION_TOOL_NAMES)[number],
    description: string,
    properties: Record<string, unknown>,
    required: string[],
    run: (params: Record<string, unknown>, signal?: AbortSignal) => unknown | Promise<unknown>,
  ) =>
    ({
      name,
      label: name,
      description,
      parameters: { type: "object", required, properties } as unknown as ToolDefinition["parameters"],
      execute: guarded(run),
    }) as ToolDefinition;
  const str = (params: Record<string, unknown>, key: string): string => {
    const value = params[key];
    if (typeof value !== "string" || value === "") throw new Error(`${key} must be a non-empty string`);
    return value;
  };
  const probeNote = "Runs the controller's real check on a copy of state: nothing is persisted. Cite the returned probeId on a proposal.";
  return [
    tool("get_evidence", "Read one recorded evidence record by ref. The payload is bounded.", { ref: STRING }, ["ref"], (p) => {
      const ref = str(p, "ref");
      return inspect.getEvidence(ref) ?? `no evidence ${ref} in this run`;
    }),
    tool(
      "list_evidence",
      `List evidence records (ref, kind, stage, generation, candidate digest), newest last, at most ${MAX_LISTED}. Every filter given must match.`,
      {
        stageId: STRING,
        kind: { type: "string", enum: ["file", "command", "workspace", "review", "other"] },
        generation: { type: "number" },
        candidateDigest: STRING,
      },
      [],
      (p) => {
        const filter: EvidenceFilter = {
          ...(typeof p.stageId === "string" ? { stageId: p.stageId } : {}),
          ...(typeof p.kind === "string" ? { kind: p.kind as NonNullable<EvidenceFilter["kind"]> } : {}),
          ...(typeof p.generation === "number" ? { generation: p.generation } : {}),
          ...(typeof p.candidateDigest === "string" ? { candidateDigest: p.candidateDigest } : {}),
        };
        const matched = inspect.listEvidence(filter);
        const stage = (r: { payload?: unknown }) => (r.payload as { producer?: { stageId?: string } } | undefined)?.producer?.stageId;
        return {
          total: matched.length,
          records: matched.slice(-MAX_LISTED).map((r) => ({
            ref: r.ref,
            kind: r.kind,
            ...(stage(r) !== undefined ? { stageId: stage(r) } : {}),
            ...(r.generation !== undefined ? { generation: r.generation } : {}),
            ...(r.candidateDigest !== undefined ? { candidateDigest: r.candidateDigest } : {}),
          })),
        };
      },
    ),
    tool("list_receipts", "List the run's receipts: id, stage, requirement, validity.", {}, [], () =>
      inspect.listReceipts().map((r) => ({ id: r.id, stageId: r.stageId, requirementId: r.requirementId, valid: r.valid })),
    ),
    tool(
      "read_candidate",
      "Read a file of the workspace candidate (relative to the run worktree), optionally lines start..end (1-based, inclusive).",
      { path: STRING, range: { type: "object", properties: { start: { type: "number" }, end: { type: "number" } } } },
      ["path"],
      async (p, signal) => {
        const read = await inspect.readCandidate(str(p, "path"), signal);
        if ("error" in read) return `Error: ${read.error}`;
        const range = p.range as { start?: number; end?: number } | undefined;
        if (range === undefined) return read.text;
        const lines = read.text.split("\n");
        const start = Math.max(1, Math.floor(range.start ?? 1));
        const end = Math.min(lines.length, Math.floor(range.end ?? lines.length));
        return lines.slice(start - 1, end).join("\n");
      },
    ),
    tool("diff_candidate", "The workspace candidate as a unified diff against the pinned base commit.", {}, [], async (_p, signal) => {
      const read = await inspect.diffCandidate(signal);
      return "error" in read ? `Error: ${read.error}` : read.diff === "" ? "(no changes)" : read.diff;
    }),
    tool(
      "check_validate",
      `Would validate for this stage be accepted now? Returns accepted, evaluated and each requirement's outcome, as a real validate would. ${probeNote}`,
      { stageId: STRING, requirementIds: STRINGS },
      ["stageId"],
      (p, signal) =>
        inspect.checkValidate(
          { stageId: str(p, "stageId"), ...(Array.isArray(p.requirementIds) ? { requirementIds: p.requirementIds as string[] } : {}) },
          signal,
        ),
    ),
    tool(
      "check_activation",
      `Would activate_repair for this artifact be admitted, and if not why? ${probeNote}`,
      { artifactId: STRING },
      ["artifactId"],
      (p, signal) => inspect.checkActivation(str(p, "artifactId"), signal),
    ),
    tool(
      "check_checkout",
      `Would a job's checkout spec ({from:"candidate", revertPatch?, write?} or {from:"base", paths, write?}; write: [{path, content}] files added before the commit) apply, and if not why? ${probeNote}`,
      { spec: { type: "object", additionalProperties: true } },
      ["spec"],
      (p, signal) => inspect.checkCheckout(p.spec as Parameters<SupervisorInspection["checkCheckout"]>[0], signal),
    ),
    tool(
      "read_artifact",
      "Read a file an evidence record cites under artifacts (a check's kept logs, a diagnostic job's full output), a page at a time: path as the record lists it, offset in bytes (default 0), limit at most 6000 bytes. The reply says nextOffset and eof.",
      { ref: STRING, path: STRING, offset: { type: "number" }, limit: { type: "number" } },
      ["ref", "path"],
      async (p, signal) => {
        if (inspect.readArtifact === undefined) return "Error: this controller offers no artifact reads";
        let limit = typeof p.limit === "number" ? p.limit : undefined;
        // The whole reply fits the bound uncut: a page that would not (a very long path in its header) is read shorter.
        for (;;) {
          const read = await inspect.readArtifact(
            {
              ref: str(p, "ref"),
              path: str(p, "path"),
              ...(typeof p.offset === "number" ? { offset: p.offset } : {}),
              ...(limit !== undefined ? { limit } : {}),
            },
            signal,
          );
          if ("error" in read) return `Error: ${read.error}`;
          const reply = artifactPageText(read);
          const excess = reply.length - MAX_INSPECTION_CHARS;
          const bytes = read.nextOffset - read.offset;
          if (excess <= 0 || bytes <= 4) return reply;
          limit = Math.max(4, bytes - excess);
        }
      },
    ),
  ];
}

/** Separates a `read_artifact` reply's header line from the page, which follows it verbatim. */
export const ARTIFACT_PAGE_MARKER = "--- page (verbatim, not JSON) ---";

/**
 * A `read_artifact` reply: one JSON header line (where the page is, `nextOffset`, `eof`), then the page's text as
 * it is in the file, never JSON-escaped. A page holds at most 6,000 bytes, so at most 6,000 characters, and the
 * header stays far under the rest of the 8,000-character bound: the reply is never cut, and following
 * `nextOffset` reads every byte once.
 */
export function artifactPageText(page: ArtifactPage): string {
  const { text, ...where } = page;
  return `${JSON.stringify(where)}\n${ARTIFACT_PAGE_MARKER}\n${text}`;
}

/** How a controller rejection reads to the model: the failed precondition and current value, and what is left this turn. */
export function rejectionText(rejection: SupervisorRejection): string {
  const head = `the controller would not admit this ${rejection.action}: ${rejection.reason}`;
  if (rejection.remaining <= 0) {
    return `${head}. That was the last inadmissible proposal allowed this turn; the controller now applies its safe default`;
  }
  return `${head}. ${rejection.remaining} more inadmissible proposal${rejection.remaining === 1 ? "" : "s"} allowed this turn before the controller applies its safe default`;
}

function schema(properties: Record<string, unknown>): ToolDefinition["parameters"] {
  return { type: "object", required: Object.keys(properties), properties } as unknown as ToolDefinition["parameters"];
}
