// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/** Public value contracts for GraphLoom plugins. No Accept operation exists. */

import type { ExecutorInputShape } from "./executor.js";
import type { GraphRehearsal } from "./rehearsal.js";

export const PROTOCOL_VERSION = 1 as const;

export type StageId = string;
export type RequirementId = string;
export type JobId = string;
export type EvidenceRef = string;
export type Fingerprint = string;

export type ValidationStatus = "passed" | "failed" | "inconclusive";

export interface Requirement {
  id: RequirementId;
  /** Human-readable statement independent of the checking predicate. */
  statement: string;
  evidenceSchema: string;
  /**
   * Requirement IDs whose evidence this requirement's validator reads as
   * context. Their currently admitted bindings are pinned into this
   * requirement's receipt as prerequisiteBindings, so a later qualified
   * replacement of any of them invalidates this receipt too.
   */
  prerequisiteRequirementIds?: RequirementId[];
  /**
   * When this requirement's evidence is not workspace bytes (e.g. a decision
   * record an agent can revise before any code changes), the resultSchema of
   * the job output whose digest anchors this requirement's receipt in
   * acceptedIdentity, keyed by this same string.
   */
  identityArtifactSchema?: string;
}

export interface ValidatorBinding {
  requirementId: RequirementId;
  validatorId: string;
  version: string;
  independence?: "none" | "separate-reviewer";
}

/** A node of the graph (docs/design-graph-topology.md §3.1); the SDK keeps the name stage. */
export interface StageDefinition {
  id: StageId;
  name: string;
  requirementIds: RequirementId[];
  /**
   * Who may enter this node: the graph along declared edges (`graph`, the
   * default), or only the supervisor (`supervisor`, a supervisor-only node,
   * docs/design-graph-topology.md §5). `supervisor` needs declared `edges`.
   */
  entry?: "graph" | "supervisor";
  /** Most visits of this node in a run, 1 to 64. Required for a supervisor-only node; needs declared `edges`. */
  maxVisits?: number;
  /**
   * Supervisor-only nodes: `true`, the supervisor may enter this node only in
   * a recovery episode whose graph handover offers it (`SuperviseSpec.offers`);
   * an episode the controller opened itself, or a handover that does not offer
   * it, refuses the `enter` (docs/design-graph-topology.md §5.6). Absent or
   * `false`: any episode may enter it, as before.
   */
  enterWhenOffered?: boolean;
}

/** A directed edge between two nodes (docs/design-graph-topology.md §3.1). */
export interface EdgeDefinition {
  from: StageId;
  to: StageId;
}

/**
 * A graph's topology with its defaults applied (`normalizeTopology`): the
 * declared edges, or, for a definition without `edges`, the implicit chain of
 * docs/design-graph-topology.md §3.3.
 */
export interface GraphTopology {
  start: StageId;
  terminal: StageId[];
  edges: EdgeDefinition[];
  /** True for a definition without `edges`, normalized to the implicit chain. */
  implicit: boolean;
}

/** The run's topology and where the run is on it (`RunView.topology`, docs/design-graph-topology.md §4.1). */
export interface TopologyView extends GraphTopology {
  /** The live path: visits of graph-entered nodes from `start`, no node twice; the last is the tail. */
  path: StageAttempt[];
  /** The open side visit of a supervisor-only node, when there is one. */
  sideVisit?: StageAttempt;
}

export interface GraphDefinition {
  graphId: string;
  version: string;
  /** The node set. */
  stages: StageDefinition[];
  /**
   * Directed edges between `stages` (docs/design-graph-topology.md §3).
   * Absent: the implicit chain (`normalizeTopology`), forward to the next
   * stage and back to every earlier one.
   */
  edges?: EdgeDefinition[];
  /** The node a run starts at; needs `edges`. Default: the first graph-entered node in `stages`. */
  start?: StageId;
  /** Nodes a run may complete at; needs `edges`. Default: every graph-entered node with no out-edge. */
  terminal?: StageId[];
  requirements: Requirement[];
  defaultValidators: ValidatorBinding[];
  privateStateSchema?: string;
  /** What the run's workspace needs before any stage runs; the controller enforces it. */
  environment?: EnvironmentDeclaration;
  /**
   * Shapes this graph's own agent jobs ask for, by the name it gives each in
   * JobSpec.resultSchema and a requirement's evidenceSchema. The SDK and
   * controller carry these opaquely; see docs/design-agent-contract-robustness.md.
   */
  resultContracts?: import("./result-contract.js").ResultContract[];
  /**
   * Budgets this graph (or the task config it was described with) expects a
   * run to need. Intake applies them over the controller's defaults and
   * under the task's own `budgets`; each stays finite and is validated the
   * same way. Not compared on resume or repair: a run keeps the budgets it
   * was intaken with.
   */
  defaultBudgets?: GraphBudgetDefaults;
  /**
   * Toolchains this graph (or the task config it was described with) needs on
   * a run's `PATH`, name to exact version (`{ "go": "1.27.4" }`), as a task
   * file's `toolchains:` block names them (docs/design-toolchains.md §2).
   * Intake merges them under the task's own block (the task's version wins
   * for a name both declare); each still resolves only through the operator's
   * toolchains config, and the run pins what it resolved. A value may instead
   * be `from:<path>` (`{ "go": "from:go.mod" }`): the version is read from that
   * file at the run's base commit at intake (docs/design-toolchains.md §2.1).
   * The SDK checks the names and the values' shape only (`TOOLCHAIN_NAME`,
   * `isToolchainDeclaration`). Read at intake only, like `defaultBudgets`: a
   * run keeps its pins on resume.
   */
  toolchains?: Record<string, string>;
  /**
   * The agent roles this graph's jobs play (for the task config it was
   * described with), for the operator's `graphloom doctor --task`
   * (docs/design-release.md §4.4). Returned from code like `defaultBudgets`.
   * The SDK checks the shape only; the controller never reads it, and the
   * CLI treats `role` and `setting` as opaque text.
   */
  agentRoles?: AgentRoleDeclaration[];
  /**
   * Which supervisor harness this graph prefers for its recovery
   * (docs/design-supervisor-harnesses.md §7.1), for the task config it was
   * described with. Returned from code like `defaultBudgets`. The SDK checks
   * the shape only; the controller stores it with the run, read at intake and
   * never compared on resume or repair, and the CLI resolves it against the
   * operator's enabled harnesses.
   */
  supervisor?: SupervisorPreference;
  /**
   * Decisions the graph asks the operator to make with `graphloom resume
   * <run> --approve <id>` or `--decline <id>`, as data. The controller
   * records each decision as `operator-approval` evidence under the run lock
   * and never reads what an approval means; the graph's `advance` does.
   */
  approvals?: ApprovalDeclaration[];
}

/** One operator decision a graph declares (`GraphDefinition.approvals`; docs/design-pr-review-graph.md section 11). */
export interface ApprovalDeclaration {
  /** The id `--approve` and `--decline` name: `[a-z][a-z0-9-]{0,63}`. */
  id: string;
  /** The stage the approval opens, shown as is; the controller does not look it up. */
  stageId?: string;
  /** One line telling the operator what approving means. */
  description?: string;
  /**
   * Worktree-relative files whose bytes an approval pins (path, SHA-256,
   * size) in its evidence; at most 256 KiB together.
   */
  files?: string[];
  /**
   * Set when this version cannot act on an approval (for example, the stage
   * it opens does not exist yet): `--approve` is refused with this message,
   * and `--decline` still records.
   */
  unavailable?: string;
  /**
   * Named values the operator may give with `--approve <id> --input
   * <name>=<value>`, as data. The controller checks each against its
   * declaration (declared name, `pattern`, `MAX_APPROVAL_INPUT_CHARS`, and that
   * every `required` one is given), records
   * the values in the `operator-approval` evidence and never reads what one
   * means; the graph's `advance` does.
   */
  inputs?: ApprovalInputDeclaration[];
}

/** One operator input of an approval (`ApprovalDeclaration.inputs`). */
export interface ApprovalInputDeclaration {
  /** The name `--input` gives: `[a-z][a-z0-9-]{0,31}`, unique within the approval. */
  name: string;
  /** One line telling the operator what the value is. */
  description?: string;
  /** A regular expression the whole value must match (the controller anchors it); absent, any value of up to `MAX_APPROVAL_INPUT_CHARS`. */
  pattern?: string;
  /**
   * Set when an approve must give this input: `--approve <id>` without it is
   * refused before anything is recorded, naming the missing inputs. Default
   * false (the input is one the operator may give). A decline takes no inputs.
   */
  required?: boolean;
}

/** The supervisor harnesses a graph may name (docs/design-supervisor-harnesses.md §7.1). */
export const SUPERVISOR_HARNESSES = ["pi", "claude-code", "codex"] as const;
export type SupervisorHarnessId = (typeof SUPERVISOR_HARNESSES)[number];

/** A graph's supervisor preference (`GraphDefinition.supervisor`). */
export interface SupervisorPreference {
  /** The graph's order; the first one the operator enabled and that is available here is used. */
  harnesses: SupervisorHarnessId[];
  /**
   * Model hints per harness, best first. Each is honored only when the
   * operator configured that model for the harness, and then reorders the
   * operator's models; an unconfigured hint is ignored.
   */
  models?: Partial<Record<SupervisorHarnessId, string[]>>;
  /** Refuse the run instead of falling back to the operator's order; default false. */
  required?: boolean;
}

/** One agent role a graph declares (`GraphDefinition.agentRoles`). */
export interface AgentRoleDeclaration {
  /** The plugin's own name for the role, shown as is. */
  role: string;
  /** The harness the resolved profile assigns, such as `claude-code`. */
  harness: string;
  /** Whether the role's jobs change the workspace. */
  access: "read" | "write";
  /** Roles whose harness this one must not share. */
  distinctFrom?: string[];
  /** Where the operator changes the harness, such as `harnesses.verifier`. */
  setting?: string;
}

/** Run budget defaults a graph may declare; every value is a positive safe integer. */
export interface GraphBudgetDefaults {
  agentInvocations?: number;
  jobs?: number;
  decisions?: number;
  corrections?: number;
  waitMs?: number;
  activeMs?: number;
  recoveryReserve?: number;
  probes?: number;
}

/** A toolchain's name, in a task file or a graph's `toolchains`: what the operator's toolchains config keys it by. */
export const TOOLCHAIN_NAME = /^[a-z][a-z0-9-]{0,31}$/;
/** A toolchain's exact version: no path, no range. */
export const TOOLCHAIN_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;
/** The most toolchains a graph's `toolchains` may name. */
export const MAX_GRAPH_TOOLCHAINS = 8;
/**
 * A toolchain declared by where its version is written in the repository instead of a literal:
 * `from:<path>`, a relative path of plain segments (no `.` or `..`, no leading `/`) to a file at the run's base commit,
 * such as `from:go.mod` or `from:web/.nvmrc` (docs/design-toolchains.md §2.1). Which files can be read, and for which
 * toolchain, is the composition root's; the shape is all the SDK, the controller and a loop check.
 */
export const TOOLCHAIN_FROM = /^from:(?!\.\.?(?:\/|$))[A-Za-z0-9._-]+(?:\/(?!\.\.?(?:\/|$))[A-Za-z0-9._-]+)*$/;
/** The longest `from:<path>` declaration. */
export const MAX_TOOLCHAIN_FROM = 200;

/** The file a `from:<path>` toolchain declaration names, or undefined when the value is not one. */
export function toolchainFromFile(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= MAX_TOOLCHAIN_FROM && TOOLCHAIN_FROM.test(value) ? value.slice("from:".length) : undefined;
}

/** A toolchain declaration a task file, a graph's `toolchains` or a loop may carry: an exact version, or `from:<path>`. */
export function isToolchainDeclaration(value: unknown): value is string {
  return typeof value === "string" && (TOOLCHAIN_VERSION.test(value) || toolchainFromFile(value) !== undefined);
}

/** The budget names a graph's `defaultBudgets` may set. */
export const GRAPH_BUDGET_KEYS = [
  "agentInvocations",
  "jobs",
  "decisions",
  "corrections",
  "waitMs",
  "activeMs",
  "recoveryReserve",
  "probes",
] as const satisfies ReadonlyArray<keyof GraphBudgetDefaults>;

/** A command the controller runs with the built-in command executor. */
export interface EnvironmentCommand {
  id: string;
  argv: string[];
  timeoutMs?: number;
  /**
   * Prepare commands only; declared together with `outputs`. Repository-relative
   * globs (`**`, `*`, `?`; a leading `!` excludes) of the files the command's
   * output depends on. The controller keys a run-scoped cache by the digest of
   * these files' contents in the checkout plus `argv`, so list everything the
   * command reads: a file missing from here can leave stale output restored.
   */
  inputs?: string[];
  /**
   * Globs of the files and relative symbolic links the command writes. After a
   * successful run they are saved; a later checkout whose inputs are unchanged
   * gets them copied back and the command does not run. List only what the
   * command writes, and only files the repository ignores.
   */
  outputs?: string[];
}

/**
 * Environment variable the controller sets for every environment check and
 * preparation command: the absolute path of the graph bundle's root directory
 * (the directory holding `graphloom.manifest.json`). A check runs in the
 * worktree, so this is how it finds what the bundle ships, such as a tool from
 * the bundle's own dependencies or a script of its own.
 */
export const PLUGIN_ROOT_ENV = "GRAPHLOOM_PLUGIN_ROOT";

/**
 * Environment variable the controller sets for every environment check and
 * preparation command beside PLUGIN_ROOT_ENV: the full commit the run starts
 * from (its pinned base). In the run's worktree it is `HEAD`'s commit before
 * any change; in a checkout of a candidate, and under `graphloom check` or
 * `graphloom doctor --task` (which run the checks in the task's repository as
 * it stands), it is still the base, so a check can ask what the base holds
 * (`git cat-file -e "$GRAPHLOOM_BASE_COMMIT:<path>"`).
 */
export const BASE_COMMIT_ENV = "GRAPHLOOM_BASE_COMMIT";

/**
 * Environment variable every run-end teardown command sees (docs/design-typescript-core.md §20): the run's id,
 * so it removes exactly what the run's jobs created. A graph may pass the same variable to its own jobs.
 */
export const RUN_ID_ENV = "GRAPHLOOM_RUN_ID";
/** Environment variable a run-end teardown command sees: why the run ended (`TeardownTrigger`). */
export const TEARDOWN_TRIGGER_ENV = "GRAPHLOOM_TEARDOWN_TRIGGER";
/** Why GraphLoom ran a run's teardown: it succeeded, stopped with a final stop, was canceled (hub), or deleted or purged. */
export type TeardownTrigger = "succeeded" | "final-stop" | "canceled" | "deleted";
/** The most commands an environment's `teardown` may declare. */
export const MAX_TEARDOWN_COMMANDS = 4;
/** A teardown command's wall clock when it names none, and the most it may name. */
export const DEFAULT_TEARDOWN_TIMEOUT_MS = 10 * 60_000;
export const MAX_TEARDOWN_TIMEOUT_MS = 30 * 60_000;

export interface EnvironmentDeclaration {
  /**
   * Tools the run needs. The controller runs them in the worktree before any
   * job at the start of a run, on every resume, and after a repair is
   * activated. A failing check stops the run. Checks and preparation see the
   * bundle's root in `$GRAPHLOOM_PLUGIN_ROOT` (PLUGIN_ROOT_ENV) and the run's
   * base commit in `$GRAPHLOOM_BASE_COMMIT` (BASE_COMMIT_ENV).
   */
  checks?: EnvironmentCommand[];
  /**
   * Preparation such as code generation, run after the checks in the worktree
   * and in every disposable checkout. It may change only files Git ignores.
   */
  prepare?: EnvironmentCommand[];
  /**
   * Files this declaration was written against, by SHA-256 of their bytes at
   * the pinned base commit. A mismatch blocks normal jobs; only a qualified
   * repair that updates the declaration lets the run continue: a plugin
   * repair, or, under the sourceRepair grant, `qualify_repair` target
   * `environment`, which re-pins a file that drifted in the base to its
   * observed digest once the checks pass against it.
   */
  pinnedFiles?: Array<{ path: string; sha256: string }>;
  /**
   * Run-end teardown (docs/design-typescript-core.md §20): commands GraphLoom
   * runs once the run ends (it succeeded, stopped with a final stop, its hub
   * submission was canceled, or it is deleted or purged) to remove what the
   * graph's jobs left outside the worktree on purpose, such as a kept test
   * cluster. Run in the worktree with RUN_ID_ENV, TEARDOWN_TRIGGER_ENV,
   * PLUGIN_ROOT_ENV and BASE_COMMIT_ENV set; each must succeed when there is
   * nothing to remove, since it may run on a run that created nothing and more
   * than once. At most MAX_TEARDOWN_COMMANDS; not counted with the checks and
   * preparation; no `inputs` or `outputs`.
   */
  teardown?: EnvironmentCommand[];
}

export interface TaskInputs {
  request: string;
  repo?: string;
  options?: Record<string, unknown>;
}

export interface StageAttempt {
  stageId: StageId;
  attempt: number;
}

export interface Receipt {
  id: string;
  stageId: StageId;
  requirementId: RequirementId;
  validatorBinding: ValidatorBinding;
  candidateFingerprint: Fingerprint;
  evidenceRefs: EvidenceRef[];
  valid: boolean;
  /** The workspace change this receipt accepted; the run cannot complete once it changes. */
  candidateDigest?: Fingerprint;
  /**
   * Component digests that must stay unchanged for this receipt to stay
   * valid: "workspace" plus, for a requirement whose evidence is not
   * workspace bytes, a named artifact digest keyed by its
   * Requirement.identityArtifactSchema.
   */
  acceptedIdentity?: Record<string, Fingerprint>;
  /**
   * Full validator identity (validatorId and version) of every other
   * requirement this receipt's evidence depended on at acceptance time.
   * A requirement's own Requirement.prerequisiteRequirementIds names them.
   */
  prerequisiteBindings?: Record<RequirementId, ValidatorBinding>;
}

/**
 * A part of an evidence payload the controller moved out into a content-addressed blob
 * (`<stateDir>/evidence/sha256/<hex>.json`); the payload holds `null` where it was.
 */
export interface ExternalizedPart {
  /** Keys and indexes from the payload root to the part; never empty. */
  path: Array<string | number>;
  /** SHA-256 (hex) of the part's JSON text, which is also the blob's name. */
  sha256: string;
  /** Size of that JSON text in bytes. */
  bytes: number;
}

/** Who caused an evidence record: the graph, the supervisor's recovery, or an operator. */
export type EvidenceOriginBy = "graph" | "supervisor" | "operator";

/**
 * The origin of an evidence record, a generic fact the controller knows from
 * the decision that dispatched the job: `graph` (a graph decision), `supervisor`
 * (a work dispatch, check or recheck made in recovery, or a recheck the
 * supervisor requested) or `operator` (an answer, a decline, an approval, an
 * operator conversation, or a recheck `resume --recheck` requested). The
 * controller never reads what a plugin means by a job.
 */
export interface EvidenceOrigin {
  by: EvidenceOriginBy;
  /**
   * The dispatch key of the job that produced the record (`jobId`, or
   * `purpose:executorId`), the same key `AgentSessionView.dispatchKey` carries.
   * Absent for a record no job produced.
   */
  dispatchKey?: string;
}

export interface EvidenceRecord {
  ref: EvidenceRef;
  kind: "file" | "command" | "workspace" | "review" | "other";
  fingerprint?: Fingerprint;
  payload?: unknown;
  /** Large payload parts stored outside the record; each is `null` in `payload` at its path. Absent when the payload is inline. */
  externalized?: ExternalizedPart[];
  /**
   * Who dispatched the job that produced this record. Absent on a record kept
   * before it existed and on controller bookkeeping no job or operator
   * decision produced: read an absent origin as unknown, not as the graph's.
   */
  origin?: EvidenceOrigin;
  /** Controller generation that produced this evidence: producer metadata and a version-transition/crash-recovery fence, not a freshness boundary. */
  generation?: number;
  /**
   * Digest of the workspace change (every path that differs from the pinned
   * base commit, with its content) the evidence was produced against.
   */
  candidateDigest?: Fingerprint;
  /** The producing job's declared JobSpec.resultSchema, stamped by the controller; anchors a non-workspace requirement's acceptedIdentity component. */
  resultSchema?: string;
  /** Outcome of checking this evidence against its producing job's declared result contract, when it named one. */
  contract?: {
    name: string;
    status: "valid" | "invalid" | "repaired";
    problems: string[];
    repairs?: string[];
  };
}

export interface OutstandingOperation {
  operationId: string;
  kind: string;
  stageId?: StageId;
}

export interface BudgetRemaining {
  agentInvocations: number;
  jobs: number;
  decisions: number;
  corrections: number;
  /** Milliseconds the controller may still spend waiting out executor retry timing. */
  waitMs?: number;
  /** Milliseconds of execution the run has left; it runs down only while a controller is running the run. */
  activeMs?: number;
  /** Dry-run probes the supervisor may still run; absent when the task sets no probe budget. */
  probes?: number;
}

export interface RunView {
  runId: string;
  /**
   * The command the operator runs to resume this run, without flags: a
   * blocker that asks for a decision appends `--approve <id>`, `--decline
   * <id>` or another remedy to it. `graphloom resume <runId>` for a run the
   * operator started; the launcher's own command for one it manages (a hub
   * run: `graphloom hub resume <submission>`). Absent from an older
   * controller, where `graphloom resume <runId>` is meant.
   */
  resumeCommand?: string;
  task: TaskInputs;
  current: StageAttempt;
  receipts: Receipt[];
  evidence: EvidenceRecord[];
  outstanding: OutstandingOperation[];
  budgets: BudgetRemaining;
  validatorBindings: ValidatorBinding[];
  recoveryEpisodeId?: string;
  privateState?: string;
  generation: number;
  stateRevision: number;
  activeVersion: string;
  /** Digest of the current workspace change; compare with `EvidenceRecord.candidateDigest`. */
  candidateDigest?: Fingerprint;
  /**
   * Qualified / rejected repair candidates visible to the supervisor for
   * ActivateRepair decisions (artifact ids and status only).
   */
  repairCandidates?: Array<{
    artifactId: string;
    status: string;
    target: RepairTarget;
    executorId?: string;
    reason: string;
    candidateDigest?: string;
    qualifiedAt?: string;
    rejectionReason?: string;
    preflightSummary?: string;
    patchSummary?: string;
  }>;
  /** Settled dispatches whose agent session a later job of the same stage may continue. */
  agentSessions?: AgentSessionView[];
  /**
   * Executors the run pinned that declare an input shape, as declared data
   * the controller does not read. The supervisor composes dispatch input
   * against them; a graph may check the input it composes against the limits
   * they declare (`jsonSchemaProblem`) before it dispatches.
   */
  executors?: ExecutorView[];
  /** What repair the operator authorized and the bundle's code permits. */
  repairAuthority?: RepairAuthorityView;
  /**
   * Stages reentered but not yet settled by a fresh work-purpose dispatch in
   * the current attempt. Stage-selection must treat these as still open
   * regardless of receipt validity: a reentry whose candidate has not
   * changed yet leaves receipts valid, and without this a stage-selection
   * rule that reads receipts alone would skip the reentered stage entirely.
   */
  openAttempt?: Record<StageId, boolean>;
  /**
   * The task's config: the JSON file the task file's `config:` names, as
   * pinned at intake (a resume uses the pinned copy, never the file on disk).
   * Opaque to the controller, which never reads a field of it; the plugin
   * host attaches it to every call. Absent when the task names no config.
   */
  config?: unknown;
  /**
   * Correction-escalation and repeat-proposal state the supervisor needs.
   * Present only when at least one of the three is non-empty.
   */
  escalation?: {
    correctionTrials: Record<string, number>;
    handoff: Record<string, CorrectionHandoff>;
    repeatedProposals: Record<string, SupervisorRepeatEntry>;
  };
  /**
   * The operator's latest resume of this run, filled by the controller on
   * every resume and absent in a run never resumed. Evidence recorded at an
   * earlier generation than `generation` predates it: a failure there is
   * not by itself a reason to stop again (see `isStaleFailure`).
   */
  resume?: ResumeView;
  /**
   * The run's topology (declared, or the implicit chain), its live path and
   * an open side visit (docs/design-graph-topology.md §4.1). Routing reads
   * the path's tail; `current` keeps its meaning.
   */
  topology?: TopologyView;
  /**
   * Requirements whose check a supervisor's `validate` with `rerun` can run
   * again now (a read-only command job of their stage has settled in this
   * run). Absent when there is none.
   */
  recheckable?: RequirementId[];
  /**
   * For each requirement in `recheckable`, the graph's own recorded job a
   * `validate` with `rerun` would run again, verbatim (its instruction and
   * input, long strings cut with a marker), and the requirement's latest
   * recheck outcome when one ran. The supervisor reads this instead of
   * composing its own command for a check a validator reads
   * (docs/design-typescript-core.md §6, "Re-running a check").
   */
  recheckJobs?: RecheckableJob[];
  /**
   * The operator's answers to questions a stop asked, oldest first (the run's
   * newest few): the operator's standing instructions for the rest of the run.
   * A graph may read them and apply what they ask to what it produces or
   * checks; the controller reads no word of them. Absent until the first.
   */
  operatorAnswers?: OperatorAnswerView[];
}

/** One entry of `RunView.operatorAnswers`. */
export interface OperatorAnswerView {
  questionId: string;
  /** The question as asked. */
  question: string;
  /** The operator's answer, as given. */
  answer: string;
  /** When the answer was recorded (ISO 8601). */
  at: string;
  /** Who answered. */
  operator: string;
}

/** One entry of `RunView.recheckJobs`. */
export interface RecheckableJob {
  requirementId: RequirementId;
  stageId: StageId;
  /** The settled operation a rerun runs again. */
  operationId: string;
  /** The graph job's instruction, verbatim. */
  instruction: string;
  /** The graph job's input as recorded, each string longer than 600 characters cut and marked. */
  input?: unknown;
  /**
   * The stage's other recorded check jobs, newest first, one per distinct instruction: a rerun
   * names one with `rerun.operationId` when the requirement's evidence came from it.
   */
  otherJobs?: Array<{ operationId: string; instruction: string; input?: unknown }>;
  /**
   * The requirement's outcome in its latest recheck of this run, when one validated: when it settled (`at`, ISO 8601)
   * and, when the stage's check jobs settled after it, their operation ids (`judgedBefore`): evidence that outcome
   * never saw, so it may be stale.
   */
  latest?: { status: string; reason: string; at?: string; judgedBefore?: string[] };
  /** Why a rerun is refused now (an identical one already ran), when it is. */
  refused?: string;
}

/** What the controller tells a graph about the operator's latest resume (docs/design-typescript-core.md §8). */
export interface ResumeView {
  /** The generation the resume started; evidence from an earlier one predates it. */
  generation: number;
  /** When the resume happened (ISO 8601). */
  at: string;
  /** The operator updated the installed plugin bundle with this resume (`--update-plugin`). */
  pluginUpdated: boolean;
  /** Why the run had stopped before this resume; absent when it had not stopped cleanly (a crash). */
  previousStopReason?: string;
  /** How the controller classified that stop: retryable, or final with something since changed. */
  previousStopRetryable?: boolean;
}

/** Why a stage's correction trials are handed off to the supervisor. */
export interface CorrectionHandoff {
  since: string;
  reason: string;
  trials: number;
}

/** A supervisor proposal repeated with no progress since it was last made. */
export interface SupervisorRepeatEntry {
  triggerCode: string;
  stageId?: string;
  actionType: string;
  count: number;
}

export interface RepairAuthorityView {
  /** `opaque`: the bundle's code cannot be patched; only validator substitution may apply. */
  contract: "source-repairable" | "opaque";
  grants: {
    sourceRepair: boolean;
    validatorSubstitution: boolean;
    executorRepair: boolean;
    /** Supervisor-originated jobs may change the operator's machine outside the run's scope. */
    hostRepair?: boolean;
  };
}

export interface ExecutorView {
  id: string;
  /** The declared input shape; absent for an executor that declares none. */
  inputShape?: ExecutorInputShape;
  /**
   * The effect the executor declares and whether the operator's grants allow
   * it now (the runner refuses its jobs when not). Declared data the controller
   * does not interpret: a plugin checks it before it dispatches an executor
   * whose effect may be withheld, instead of learning of the refusal from a
   * failed job. Both absent when the runner does not report them.
   */
  effect?: import("./executor.js").ExecutorEffect;
  effectGranted?: boolean;
}

export interface AgentSessionView {
  operationId: string;
  stageId: StageId;
  attempt: number;
  generation: number;
  /** A continuation must have the same key: `jobId`, or `purpose:executorId`. */
  dispatchKey: string;
  executorId: string;
  status: "ok" | "failed" | "conflict";
  /** The harness's own id of the session (`claude-<uuid>`, `codex-<uuid>`), which an `operator-conversation` evidence record names as its `forkSession`. */
  sessionRef?: string;
  /**
   * When the session's last turn began (ISO 8601): the job's dispatch handed to
   * the runner, or a conversation's start. With `settledAt` it gives the turn's
   * wall time. Absent on a job session recorded before it was kept.
   */
  startedAt?: string;
  /** When the session's last turn settled (ISO 8601): when the job's run ended, or a conversation's `endedAt`. */
  settledAt?: string;
  /** Operation this session continued, when it was not fresh. */
  continuedFrom?: string;
  /** The harness that ran the session (`claude-code`, `codex`, `pi`). */
  harness?: string;
  /** `operator` for a conversation an operator had with a fork (`graphloom session open`); absent for a job's session. */
  origin?: "operator";
  /** A conversation's parent: the `operationId` of the session it forked. */
  parent?: string;
  /** The input context of the session's last model call (a conversation's); a plugin compares it with its own bound. */
  contextTokens?: number;
}

export type JobKind = "agent" | "command";
/** `JobSpec.onFailure`: recover from every failure (the default), or return a definite one to the graph. */
export type JobFailureHandling = "recover" | "return";
export type JobPurpose = "work" | "check" | "review" | "repair" | "diagnostic" | "verify";

export interface JobSpec {
  jobId?: JobId;
  stageId: StageId;
  kind: JobKind;
  purpose: JobPurpose;
  /** Agent prompt or command argv description. */
  instruction: string;
  /**
   * An opaque label (at most `MAX_JOB_TAG_CHARS`) the controller copies into the
   * producer of the job's evidence, so a graph can tell from the evidence alone
   * what the job was given. The controller does not read it.
   */
  tag?: string;
  /**
   * A supervisor's command job that runs the same program as a command of a
   * recorded graph job at the same or a wider scope is refused (the graph's own
   * check runs through `validate` with `rerun`); a non-empty justification
   * (what the graph's command does not cover) admits it. Ignored elsewhere.
   * At most `MAX_JOB_JUSTIFICATION_CHARS`.
   */
  justification?: string;
  resultSchema?: string;
  /** Paths the job may change: `path`, `.` for the whole workspace, `!path` to forbid one. */
  writeScope?: string[];
  readOnly?: boolean;
  /**
   * Pinned executor identity for durable admission.
   * When omitted, the controller pins a built-in agent/command executor from `kind`.
   */
  executor?: import("./executor.js").ExecutorPin;
  /** Bounded JSON-serializable input for the pinned executor. */
  input?: unknown;
  /** Declared effect; the runner refuses an executor whose effect differs. */
  effect?: import("./executor.js").ExecutorEffect;
  /** Tools the job's agent may call; each call is admitted as a child operation. */
  tools?: import("./executor.js").ToolBinding[];
  /**
   * Operation id of an earlier dispatch in this run (see `RunView.agentSessions`)
   * whose agent session this job continues. Omit to start a fresh session.
   */
  continueFrom?: string;
  /**
   * Wall-clock limit (ms) this job asks for, instead of the operator's default
   * for its executor; at most `MAX_JOB_TIMEOUT_MS`. Bounded twice: the runner
   * clamps it to the operator's ceiling for the executor
   * (`ExecutorBinding.maxTimeoutMs`), and the controller aborts any job when
   * the run's active-time budget runs out. A job may also ask for less.
   */
  timeoutMs?: number;
  /**
   * Agent jobs: how many times the controller continues this job's own
   * agent session (`continueFrom` the timed-out operation) when the job runs
   * out of its wall clock after changing the worktree, before the timeout
   * goes to recovery. The allowance is per attempt: each dispatch the graph
   * or supervisor makes gets its own, and the continuations (and controller
   * retries) chained from it share it, durably across a resume. Each
   * continuation is a dispatch charged to the run's budgets like any other.
   * A timeout without a worktree change or a resumable session, or past
   * this bound, goes to recovery as before. Default 0; at most
   * `MAX_TIMEOUT_CONTINUATIONS`.
   */
  timeoutContinuations?: number;
  /**
   * What a failure of this job means for the run (docs/design-typescript-core.md
   * §4, "A failure the graph handles"). `recover` (the default): every failure
   * takes the controller's failure path (a declared retry, then a recovery
   * episode, or a stop without a supervisor). `return`: a *definite* failure
   * is recorded as the job's evidence and handed back to the graph, which
   * decides what follows, instead of starting recovery. Definite means the
   * executor itself reported `failed` or `conflict` and declared that the try
   * changed nothing (`effects: "none"`), with no failure category (not a
   * timeout, usage limit or contract violation). Everything else still
   * recovers as before: an outcome the executor left unknown, a failure the
   * runner or controller produced (the executor crashed, could not launch, is
   * not served or not granted, the job broke its write scope), and any failure
   * of a job the supervisor dispatched. A failure the executor declared
   * retryable is retried first, as before; its last try is judged the same way.
   */
  onFailure?: JobFailureHandling;
  /**
   * Run a read-only command job in a disposable checkout instead of the
   * worktree. The controller commits the checkout's contents, runs the graph's
   * environment checks and preparation there, and records any file the
   * preparation or the job changed.
   */
  checkout?: CheckoutSpec;
  /**
   * How the runner confines this job beyond the run's own scope; the job is
   * refused, never run unconfined, where the machine cannot enforce it.
   * `bwrap`: a bubblewrap sandbox for an agent or tool. `docker`: a container
   * for a command job that runs untrusted code (the commands run inside it).
   */
  confinement?: ConfinementSpec;
  /**
   * Per-dispatch valid id sets for this job's declared result contract's own
   * `references` paths (e.g. "findings[].finding"), keyed by that same path.
   * The harness constrains the model to these ids and validates the result
   * against them; absent when the contract names no references, or this
   * dispatch has none open yet.
   */
  knownReferences?: Record<string, import("./result-contract.js").ReferenceSet>;
}

/** A path bound into a bubblewrap sandbox; `~` stands for the operator's home. */
export interface BwrapBind {
  path: string;
  readOnly: boolean;
}

/**
 * Bubblewrap confinement: the root filesystem is read-only, the home
 * directory is replaced by an empty tmpfs (holes only for the executor's own
 * state, such as an agent's login, and the paths the executor needs to start),
 * `mask` paths are hidden, `binds` are added, and `network: false` leaves the
 * job with no network at all. Absolute paths, or `~`-relative ones.
 */
export interface BwrapConfinement {
  kind: "bwrap";
  network: boolean;
  mask: string[];
  binds: BwrapBind[];
}

/**
 * Docker confinement for a command job: each command runs inside one
 * `docker run` of `image` (pinned by `@sha256:` digest, never pulled by the
 * run) with no network, a read-only root, a user-owned `tmp`, dropped
 * capabilities and these limits. `writable` and `readOnly` name the only host
 * paths mounted, each at the same path: absolute, `.` (the job's workspace),
 * a path relative to it, or `@scratch/<dir>` under the run's scratch
 * directory. `env` is the whole environment the commands see.
 */
export interface DockerConfinement {
  kind: "docker";
  image: string;
  cpus: number;
  /** Memory and swap limit, such as `8g`. */
  memory: string;
  pids: number;
  /** Size of `/tmp`, such as `1g`. */
  tmp: string;
  /** Wall clock (ms) of each command's container. */
  wallClockMs: number;
  writable: string[];
  readOnly: string[];
  env: Record<string, string>;
}

export type ConfinementSpec = BwrapConfinement | DockerConfinement;

/**
 * A file a checkout adds before it is committed: its repository-relative path
 * and its whole text, written as UTF-8 with mode 0644.
 */
export interface CheckoutWrite {
  path: string;
  content: string;
}

/**
 * `candidate`: the pinned base commit plus the whole current workspace change.
 * `base`: the pinned base commit plus only the listed changed paths, such as
 * new tests, to show they fail without the rest of the change.
 *
 * `write` adds files the job supplies (such as a test an agent returned in
 * its result) to either checkout before it is committed, never to the
 * worktree. Each path is relative, without empty, `.` or `..` segments,
 * outside `.git`, not a path the workspace change touches, not already
 * present in the checkout and not below a symbolic link; at most
 * `MAX_CHECKOUT_WRITE_FILES` files of `MAX_CHECKOUT_WRITE_BYTES` each. The
 * checkout record lists each added path with `checkoutWriteDigest` of its
 * content.
 */
export type CheckoutSpec =
  | {
      from: "candidate";
      /**
       * A unified diff (as `git diff` produces) applied in reverse to the
       * candidate checkout before commands run — undoing one specific,
       * already-identified behavioral change while keeping everything else
       * the candidate has (including earlier, already-accepted work the new
       * change may depend on to even build). The `"base"` variant below
       * cannot express this: it can only include or exclude whole paths from
       * the pinned base commit, which fails when the behavioral change and
       * the infrastructure it depends on live in the same file.
       */
      revertPatch?: string;
      write?: CheckoutWrite[];
    }
  /** `paths` may be empty only when `write` adds at least one file. */
  | { from: "base"; paths: string[]; write?: CheckoutWrite[] };

export interface ObserveSpec {
  paths?: string[];
  includeWorkspaceManifest?: boolean;
  commandId?: string;
}

export interface ValidateSpec {
  stageId: StageId;
  candidateFingerprint?: Fingerprint;
  requirementIds?: RequirementId[];
  /**
   * A supervisor action only (docs/design-typescript-core.md §6, "Re-running
   * a check"): before validating, the controller runs again, unchanged and on
   * the current candidate, the read-only command job of `stageId` that
   * produced the named requirement's evidence (its newest settled one), then
   * validates the stage on what that run records. A re-execution within the
   * existing stage, charged as a job; no new node or edge.
   */
  rerun?: RecheckSpec;
}

/** `ValidateSpec.rerun`: the requirement whose check to run again. */
export interface RecheckSpec {
  requirementId: RequirementId;
  /**
   * Which of the stage's recorded check jobs to run (`RunView.recheckJobs` lists them);
   * absent, the newest one that settled.
   */
  operationId?: string;
}

export interface ReenterSpec {
  stageId: StageId;
  reason: string;
  evidenceRefs?: EvidenceRef[];
}

/**
 * Refresh the run's base (docs/design-typescript-core.md §21): the controller,
 * in its own trusted process and never in a confined job, reads where the
 * base's source stands now (for a base fetched from a remote, it fetches the
 * remote's branch with the operator's own git configuration, read-only: it
 * adds objects and moves one remote-tracking ref), and with `rebase` moves the
 * run's base onto that commit, carrying the workspace change over with a
 * three-way merge. A file the merge cannot carry over keeps both sides between
 * conflict markers and is listed. Either way the controller records one
 * `run-base-refresh-v1` evidence record (`BaseRefreshRecord`); a graph action
 * only, the supervisor's proposals never name it.
 */
export interface RefreshBaseSpec {
  /** The node the refresh is recorded under: a live-path node, or one a forward move reaches. */
  stageId: StageId;
  /**
   * A branch of the base's remote to fetch instead of the branch the base came
   * from (a remote's default branch). Names a remote branch, so it needs a
   * remote: the base's own, else the clone's default remote.
   */
  branch?: string;
  /**
   * Any `refs/...` name of the base's remote to fetch instead (a branch of another repository's fork that the remote
   * serves under its own ref, say): fetched into a controller-owned tracking ref, with no notion of what the ref
   * is. Exclusive with `branch`, and read only: it cannot be combined with `rebase`, since a base moves onto a branch.
   */
  ref?: string;
  /** Move the run's base onto the refreshed head and carry the change over; default false: only report where the head stands. */
  rebase?: boolean;
}

/** The schema of the evidence record a `refresh_base` action leaves (`EvidenceRecord.payload.schema`). */
export const BASE_REFRESH_SCHEMA = "run-base-refresh-v1";

/** A path the three-way merge of `refresh_base` could not carry over: both sides of the conflict, as diffs from the old base. */
export interface BaseRefreshConflict {
  path: string;
  /** The run's change to the file (`git diff <previous> -- <path>`), bounded; empty when the change deleted it. */
  ours: string;
  /** What the new base changed in the file (`git diff <previous> <head> -- <path>`), bounded. */
  theirs: string;
}

/** The payload of a `run-base-refresh-v1` record. Generic: the controller says where the base stands, never what a graph makes of it. */
export interface BaseRefreshRecord {
  schema: typeof BASE_REFRESH_SCHEMA;
  stageId: StageId;
  /** Where the base came from, as `RunBase.source`: only a `remote` or `local` base can move. */
  source: "remote" | "local" | "task";
  remote?: string;
  branch?: string;
  /** The `refs/...` name the refresh fetched, when the action named one (`RefreshBaseSpec.ref`); then there is no `branch`. */
  ref?: string;
  /** The commit the base's source stands at now (the fetched remote-tracking ref, or the clone's `HEAD`). */
  head: string;
  /** The run's base before the refresh. */
  previous: string;
  /** The run's base after it: `head` when the refresh moved it, else `previous`. */
  base: string;
  /** Whether the action asked to move the base. */
  rebase: boolean;
  /** Whether the base moved. */
  moved: boolean;
  /** `head` differs from `base`: the run is behind its source (a refresh without `rebase`, or one that could not move). */
  behind: boolean;
  /** `previous` is an ancestor of `head` (the source only moved forward). */
  fastForward: boolean;
  /** Commits from `previous` to `head`, newest first, at most 50; `incomingTotal` counts all of them. */
  incoming: Array<{ commit: string; subject: string }>;
  incomingTotal: number;
  /** The files the move left with conflict markers, at most 32 with their diffs; empty when the change carried over cleanly. */
  conflicts: BaseRefreshConflict[];
  /** How many files conflicted, when more than `conflicts` lists. */
  conflictTotal: number;
  /** When the fetch finished (a remote source). */
  fetchedAt?: string;
  /** Why the base could not move or was not fetched (a task's pinned base, a repository with no remote). */
  note?: string;
  /** The source could not be read (a fetch that failed, with git's own words): nothing moved, and `head` is `previous`. */
  error?: string;
}

/** Opens a side visit of a supervisor-only node; a supervisor action only (docs/design-graph-topology.md §5.2). */
export interface EnterSpec {
  stageId: StageId;
  reason: string;
  evidenceRefs?: EvidenceRef[];
}

export interface SuperviseSpec {
  reason: string;
  evidenceRefs?: EvidenceRef[];
  /**
   * Supervisor-only nodes this handover offers the supervisor, as data the
   * controller enforces without reading what a node is for
   * (docs/design-graph-topology.md §5.6). Each still needs `enter`'s own
   * preconditions (visits left, no side visit open).
   */
  offers?: EntryOffer[];
}

/** A supervisor-only node a graph's handover offers the supervisor (docs/design-graph-topology.md §5.6). */
export interface EntryOffer {
  stageId: StageId;
  /** Why the graph offers it, in the graph's words; the supervisor's prompt shows it. */
  reason: string;
  /**
   * `true`: the supervisor must enter this node before it may stop the run in
   * this episode. A supervisor `stop` is refused while `enter` of the node
   * would be admitted (it has visits left and no side visit is open).
   */
  requiredBeforeStop?: boolean;
}

export type RepairTarget = "plugin" | "validator" | "executor";

/**
 * What `qualify_repair` may target: a repair candidate (`RepairTarget`), or
 * `environment`, which re-pins the environment declaration's drifted pinned
 * files to their digests at the pinned base commit: no candidate and no
 * activation, under the sourceRepair grant, admitted only when the
 * environment checks pass against the re-pinned declaration.
 */
export type QualifyTarget = RepairTarget | "environment";

export interface QualifyRepairSpec {
  target: QualifyTarget;
  /** Required for `executor`: a pinned executor id; its whole package is copied and repaired. */
  executorId?: string;
  /**
   * The disputed requirement. Required for a `validator` target on an opaque
   * bundle: substitution needs that requirement pinned readably in the manifest.
   */
  requirementId?: RequirementId;
  reason: string;
  evidenceRefs?: EvidenceRef[];
}

export interface ActivateRepairSpec {
  qualifiedArtifactId: string;
  reason: string;
}

export interface ReturnSpec {
  summary: string;
  evidenceRefs?: EvidenceRef[];
}

export interface StopSpec {
  reason: string;
  blocker: string;
  evidenceRefs?: EvidenceRef[];
  /**
   * What an operator's resume does with this stop (docs/design-typescript-core.md §8).
   * `true` (the default): the stop is retryable, so a resume asks the graph
   * again and it decides from current evidence; a decision made because
   * something failed should then count only failures since the resume
   * (`failuresSinceResume`, `isStaleFailure`). `false`: the stop is final
   * (a maintainer must decide, the task is incompatible, a budget is spent),
   * so a resume surfaces the same blocker without asking the graph until
   * something the stop depends on changes: the plugin bundle or active
   * version, the workspace change, or a budget the operator raised.
   */
  retryable?: boolean;
  /**
   * A question only the operator can answer (docs/design-typescript-core.md
   * §19): the supervisor's in recovery, or the graph's own when its stop needs
   * a free-text decision (a maintainer's choice between designs) rather than
   * one of the approvals it declares. The stop then waits for an answer:
   * `resume <run> --answer <id> --text <answer>` records it as evidence and
   * opens a recovery episode that starts with the question and the answer;
   * `--decline <id>` leaves the run stopped. The controller never reads what
   * a question means.
   */
  question?: StopQuestionSpec;
  /**
   * What only the operator controls, when this stop waits on it and asks no question and names no declared approval
   * (docs/design-typescript-core.md §8.1): `authority` (a grant, a token, a permission the run lacks), `environment`
   * (the task, its profile, the runner config, the machine or a service the run depends on, which the operator must fix) or
   * `decision` (a ruling or work only a person can give, such as a check the author must fix). A stop that names none of a question, an
   * approval or a need is classed a possible defect. The controller never reads what the need is. Ignored on `complete`.
   */
  needs?: StopNeed;
  /**
   * A plugin-defined label for what a `complete` stop's success amounts to
   * (`STOP_OUTCOME`: `[a-z][a-z0-9-]{0,31}`), such as `skipped` for a run that
   * delivered nothing (docs/design-typescript-core.md §8). The run still
   * succeeds; the controller records the label and the stop's blocker as the
   * run's `outcome` without reading either, and operator surfaces show the
   * status as `succeeded (<label>)` with the blocker as its result. Absent:
   * a plain success. Ignored on any other stop.
   */
  outcome?: string;
  /**
   * With a `complete` stop's `outcome`: the success leaves nothing on the
   * run's branch for the operator to deliver (what the run did has already
   * left the machine, or it did nothing), so operator surfaces say "nothing to
   * deliver" instead of naming the branch. Data the controller records with
   * the outcome and never reads. Ignored on any other stop.
   */
  nothingToDeliver?: boolean;
  /**
   * With a `complete` stop: where the run left what it delivered, as data the
   * controller records with the outcome and never reads (`RunDelivery`). Operator
   * surfaces name it instead of the run's own working branch. Needs an `outcome`
   * label to be recorded. Ignored on any other stop.
   */
  delivery?: RunDelivery;
}

/**
 * What a run reports as delivered (`StopSpec.delivery`): the branch of the
 * repository it left the change on, the commit there, and optionally a
 * reference to the artifact holding its report (a pull request body, say), and,
 * when the run published the change, where: the URL of what it opened and its
 * number on that service. All opaque to the controller; the text is bounded by
 * `MAX_DELIVERY_FIELD_CHARS`.
 */
export interface RunDelivery {
  branch: string;
  commit: string;
  bodyArtifact?: string;
  /** Where the run published the delivery (the address of what it opened). */
  url?: string;
  /** The published delivery's number on that service. */
  number?: number;
}
export const MAX_DELIVERY_FIELD_CHARS = 200;

/** Whether `value` is a well-formed `RunDelivery` (non-empty bounded one-line strings, no other keys). */
export function isRunDelivery(value: unknown): value is RunDelivery {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const entries = Object.entries(value as Record<string, unknown>);
  const text = (v: unknown): boolean => typeof v === "string" && v.length > 0 && v.length <= MAX_DELIVERY_FIELD_CHARS && !/[\0\r\n]/.test(v);
  const o = value as Record<string, unknown>;
  const number = o["number"];
  return (
    entries.every(([k]) => k === "branch" || k === "commit" || k === "bodyArtifact" || k === "url" || k === "number") &&
    text(o["branch"]) &&
    text(o["commit"]) &&
    (o["bodyArtifact"] === undefined || text(o["bodyArtifact"])) &&
    (o["url"] === undefined || text(o["url"])) &&
    (number === undefined || (typeof number === "number" && Number.isSafeInteger(number) && number > 0))
  );
}

/** `StopSpec.outcome`: a plugin-defined label, never interpreted by the controller. */
export const STOP_OUTCOME = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * A succeeded run's recorded outcome (`StopSpec.outcome`): the plugin's label
 * and the completing stop's blocker as its result, at most
 * `MAX_OUTCOME_SUMMARY_CHARS`. The controller records both opaquely.
 */
export interface RunOutcome {
  label: string;
  summary: string;
  /** The completing stop said its success leaves nothing to deliver (`StopSpec.nothingToDeliver`). */
  nothingToDeliver?: true;
  /** Where the completing stop said it left the delivery (`StopSpec.delivery`). */
  delivery?: RunDelivery;
}
export const MAX_OUTCOME_SUMMARY_CHARS = 1_000;

/** How an operator surface shows a run's status: `succeeded (<label>)` for a succeeded run with an outcome. */
export function statusWithOutcome(status: string, outcome: RunOutcome | undefined): string {
  return status === "succeeded" && outcome !== undefined ? `${status} (${outcome.label})` : status;
}

/** `StopSpec.question`: what the supervisor or the graph asks the operator. */
/** What only the operator controls (`StopSpec.needs`). */
export type StopNeed = "authority" | "environment" | "decision";
export const STOP_NEEDS: readonly StopNeed[] = ["authority", "environment", "decision"];

export interface StopQuestionSpec {
  /** The id `--answer` and `--decline` name: `[a-z][a-z0-9-]{0,31}`, not a declared approval's id. */
  id: string;
  /** The question, self-contained: what is to be decided and the options the evidence leaves; at most `MAX_QUESTION_CHARS`. */
  text: string;
}

export type GraphAction =
  | { type: "dispatch"; job: JobSpec }
  /**
   * Several independent read-only diagnostic jobs of one stage, admitted
   * together and settled together: the controller appends their receipts in
   * job order, whatever order they finish in, and the next decision sees the
   * whole batch. At most `MAX_DISPATCH_BATCH_JOBS` jobs; `limit` asks for fewer
   * at once, and the runner's own maximum bounds it either way.
   */
  | { type: "dispatch_batch"; jobs: JobSpec[]; limit?: number }
  | { type: "observe"; observe: ObserveSpec }
  | { type: "validate"; validate: ValidateSpec }
  | { type: "reenter"; reenter: ReenterSpec }
  | { type: "refresh_base"; refreshBase: RefreshBaseSpec }
  | { type: "enter"; enter: EnterSpec }
  | { type: "supervise"; supervise: SuperviseSpec }
  | { type: "qualify_repair"; qualify: QualifyRepairSpec }
  | { type: "activate_repair"; activate: ActivateRepairSpec }
  | { type: "return"; return: ReturnSpec }
  | { type: "stop"; stop: StopSpec };

export interface GraphDecision {
  action: GraphAction;
  reason: string;
  privateState?: string;
  /**
   * Evidence refs and probe ids this decision rests on. A supervisor's `stop`,
   * `reenter`, or repair that blames a validator or executor must cite at
   * least one; the controller checks that each exists (or ran this episode).
   */
  evidence?: string[];
}

export interface ValidationInput {
  requirementId: RequirementId;
  statement: string;
  evidence: EvidenceRecord[];
  /**
   * Evidence of earlier generations, oldest first. Context only: a receipt
   * rests on `evidence`, so a validator must not pass from history alone.
   */
  history?: EvidenceRecord[];
  candidateFingerprint?: Fingerprint;
  /** Digest of the live workspace change being accepted. */
  candidateDigest?: Fingerprint;
  /** The task's pinned config, as in `RunView.config`; absent when the task names none. */
  config?: unknown;
  /**
   * The task's request as intake pinned it, as in `RunView.task.request`: the
   * same text on every call of the run, also after a resume, whatever the task
   * file says now. Opaque to the controller. Optional: a validator that
   * ignores it behaves as before, and a caller with no run (a scenario check)
   * may leave it out.
   */
  request?: string;
  /**
   * Every receipt of the run, valid and replaced, as `RunView.receipts` shows
   * them, from the run's state at the call (docs/design-graph-topology.md
   * §5.4): whether a receipt accepted a record is a lookup of its
   * `evidenceRefs`. Optional: a validator that ignores it behaves as before.
   */
  receipts?: Receipt[];
  /**
   * The currently admitted validator bindings, as `RunView.validatorBindings`
   * shows them. A validator honours another requirement's receipt only when
   * the receipt's `validatorBinding` equals that requirement's binding here.
   */
  validatorBindings?: ValidatorBinding[];
}

export interface ValidationResult {
  status: ValidationStatus;
  reason: string;
  evidenceRefs?: EvidenceRef[];
}

export interface GraphPlugin {
  /**
   * The run's graph definition. `config` is the task's pinned config (see
   * `RunView.config`), absent when the task names none; a graph whose
   * stages or requirements depend on it must return the same definition for
   * the same config, since the controller pins it for the whole run.
   */
  describe(config?: unknown): GraphDefinition;
  advance(view: RunView): GraphDecision;
  /**
   * Optional: turn the arguments of `graphloom task new` into a task plan,
   * or refuse them (docs/design-typescript-core.md section 16). Pure over its
   * input: it reads no file, runs no process and has no network.
   */
  prepareTask?(input: import("./task-plan.js").PrepareTaskInput): import("./task-plan.js").PrepareTaskReply;
  /**
   * Optional: what could a loop start now (docs/design-loop.md section 14). One round of a stateless,
   * multi-round exchange: the reply asks for reads, refuses, or lists candidates. Pure over its input:
   * no file, process, network or clock (`input.now` is the only clock). The manifest's `loop` key
   * declares the bundle loopable; a bundle without one is not looped.
   */
  loopCandidates?(input: import("./loop.js").LoopCandidatesInput): import("./loop.js").LoopCandidatesReply | Promise<import("./loop.js").LoopCandidatesReply>;
}

export interface Validator {
  evaluate(input: ValidationInput): ValidationResult;
}

/** Envelope fields for cross-process messages (host ↔ plugin). */
export interface WireEnvelope {
  protocolVersion: typeof PROTOCOL_VERSION;
  runId: string;
  operationId: string;
  generation: number;
  expectedStateRevision: number;
  activeVersion: string;
  recoveryEpisodeId?: string;
}

export type WireRequest =
  | (WireEnvelope & { kind: "describe"; config?: unknown })
  | (WireEnvelope & { kind: "advance"; view: RunView })
  | (WireEnvelope & {
      kind: "evaluate";
      validatorId: string;
      input: ValidationInput;
    })
  | (WireEnvelope & { kind: "rehearsal"; entry: string; config?: unknown })
  | (WireEnvelope & { kind: "prepare_task"; input: import("./task-plan.js").PrepareTaskInput })
  | (WireEnvelope & { kind: "loop_candidates"; input: import("./loop.js").LoopCandidatesInput });

export type WireResponse =
  | (WireEnvelope & { kind: "describe_ok"; definition: GraphDefinition })
  | (WireEnvelope & { kind: "advance_ok"; decision: GraphDecision })
  | (WireEnvelope & { kind: "evaluate_ok"; result: ValidationResult })
  | (WireEnvelope & { kind: "rehearsal_ok"; rehearsal?: GraphRehearsal })
  | (WireEnvelope & { kind: "prepare_task_ok"; reply?: import("./task-plan.js").PrepareTaskReply })
  | (WireEnvelope & { kind: "loop_candidates_ok"; reply?: unknown })
  | (WireEnvelope & {
      kind: "error";
      code: "malformed" | "stale" | "oversized" | "unknown" | "internal" | "evidence_unavailable";
      message: string;
    });
