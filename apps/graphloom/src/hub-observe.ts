// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { submissionExiting, submissionOutcome } from "@graphloom/hub";
import { livePath, loadRunState, managedObservation, nodeAccepted, openQuestion, pendingApprovals, type DurableRunState, type RunCostSummary } from "@graphloom/controller";
import type { HubObservation, HubStatus, HubSubmission, MonitorActivity, MonitorJob, MonitorMetric, MonitorSnapshot, MonitorTopology } from "@graphloom/sdk";
import { describeBaseMoves, describeRunBase, hubStopBlocker, normalizeTopology, stableHash } from "@graphloom/sdk";
import { runStats } from "./stats.js";
import { withRecordedMemory } from "./hub-memory.js";

export interface OwnedMonitorResult { observation: HubObservation; snapshot?: MonitorSnapshot; monitoringError?: string; }

/** This command runs on the owning runtime; the hub consumes only versioned values. */
export async function observeOwnedRun(stateDir: string, executionOnly = false): Promise<OwnedMonitorResult> {
  const state = await loadRunState(stateDir);
  const observation = managedObservation(state);
  if (executionOnly) return { observation };
  try {
    const snapshot = snapshotOf(state, observation.observedAt);
    // Leave room for the authoritative observation below the runtime transport's 8 MiB cap.
    if (Buffer.byteLength(JSON.stringify(snapshot)) > 6 * 1024 * 1024) throw new Error("monitor snapshot exceeds its 6 MiB transport budget");
    return { observation, snapshot };
  } catch (error) {
    return { observation, monitoringError: (error instanceof Error ? error.message : String(error)).slice(0, 1024) };
  }
}

/**
 * The run's blocker; a final supervisor stop that asked no question of its own (one recorded before
 * questions existed) also names how to answer it as question `stop` (docs/design-typescript-core.md §19).
 */
function questionBlocker(state: DurableRunState): string | null {
  const blocker = state.blocker ?? state.stopReason ?? null;
  const question = openQuestion(state);
  if (question?.implicit !== true) return blocker;
  return `${blocker ?? "stopped"} Answer it as question ${question.id}: ${question.answerCommand}; or decline: ${question.declineCommand}`;
}

/** Pure projection of settled controller facts. Absence never becomes zero or live telemetry. */
export function snapshotOf(state: DurableRunState, observedAt: string): MonitorSnapshot {
  const stats = runStats(state, Number.isFinite(Date.parse(observedAt)) ? new Date(observedAt) : new Date());
  const traversal = traversalOf(state);
  const topology = topologyOf(state, traversal);
  const jobs: MonitorJob[] = (state.agentSessions ?? []).map((session) => ({
    id: session.operationId, stageId: session.stageId, attempt: session.attempt, status: session.status,
    executor: session.executorId, ...(session.harness !== undefined ? { harness: session.harness } : {}),
    ...(session.summary !== undefined ? { instruction: session.summary } : {}),
    workspace: state.worktreePath, ...(typeof session.sessionRef === "string" && session.sessionRef.length > 0 ? { sessions: [session.sessionRef] } : {}),
  }));
  // Every other job the run recorded (command jobs above all), as `stats` counts them: by the
  // producer of its evidence, leaving out environment checks and an agent's own tool calls.
  const recorded = new Map<string, MonitorJob>();
  for (const record of state.evidence ?? []) {
    const payload = record.payload !== null && typeof record.payload === "object" && !Array.isArray(record.payload) ? record.payload as Record<string, unknown> : undefined;
    const producer = payload?.producer !== null && typeof payload?.producer === "object" ? payload.producer as Record<string, unknown> : undefined;
    if (producer === undefined || typeof producer.operationId !== "string" || typeof producer.stageId !== "string") continue;
    if (typeof producer.parentOperationId === "string" || payload!.environment !== undefined || jobs.some((job) => job.id === producer.operationId)) continue;
    const job = recorded.get(producer.operationId) ?? {
      id: producer.operationId, stageId: producer.stageId, attempt: typeof producer.attempt === "number" ? producer.attempt : 0, status: "settled",
      label: `${typeof producer.kind === "string" ? producer.kind : "job"}${typeof producer.purpose === "string" ? ` (${producer.purpose})` : ""}`,
      ...(typeof producer.executorId === "string" ? { executor: producer.executorId } : {}),
      workspace: state.worktreePath, evidence: [],
    };
    job.evidence!.push(record.ref);
    recorded.set(producer.operationId, job);
  }
  jobs.push(...recorded.values());
  // A batch in flight shows each of its unsettled jobs, in index order, as a job of its own.
  for (const pending of [...(state.pendingDispatch !== undefined ? [state.pendingDispatch] : []), ...(state.pendingBatch?.entries ?? [])]) if (!jobs.some((job) => job.id === pending.operationId)) jobs.push({
    id: pending.operationId, stageId: pending.stageId, attempt: state.current.attempt, status: pending.status,
    label: pending.job.purpose, instruction: pending.job.instruction, workspace: state.worktreePath,
    ...(pending.job.executor !== undefined ? { executor: pending.job.executor.id } : {}),
    ...(pending.job.writeScope !== undefined ? { scope: pending.job.writeScope } : {}),
  });
  const activity: MonitorActivity[] = (state.remedies ?? []).map((remedy, i) => ({
    id: `remedy:${remedy.at}:${i}`, observedAt: remedy.at, kind: remedy.condition, summary: remedy.remedy,
  }));
  for (const session of state.agentSessions ?? []) activity.push({
    id: `session:${session.operationId}`, observedAt: session.settledAt, kind: "job-settled", summary: `${session.stageId}: ${session.status}${session.summary ? ` — ${session.summary}` : ""}`,
  });
  // A succeeded run hides its blocker (nothing blocks it), yet what the graph said as it completed (a headline of what it
  // did, for a graph that has no agent to speak) is the one line an operator wants: show it as the run's last line.
  const completion = state.status === "succeeded" && state.blocker !== undefined && state.blocker.trim() !== "" && state.blocker !== "none" ? state.blocker : undefined;
  // Dated by the run's latest recorded settle time (the hub's merge uses the submission's own `updatedAt`), never by when it is drawn.
  const settledAt = [...(state.agentSessions ?? []).map((session) => session.settledAt), ...(state.remedies ?? []).map((remedy) => remedy.at)].sort().at(-1) ?? observedAt;
  if (completion !== undefined) activity.push({ id: "run-settled", observedAt: settledAt, kind: "run-complete", summary: `${state.stopReason ?? "complete"}: ${completion}` });
  activity.sort((a, b) => a.observedAt.localeCompare(b.observedAt));
  const metrics: MonitorMetric[] = [{
    id: "model-calls", label: "Recorded model calls", value: stats.agentInvocations.total ?? null,
    unit: "calls", source: stats.usageSource.kind, exactness: stats.agentInvocations.exactness === "exact" ? "reported" : "estimated",
  }, ...costMetrics(stats.cost)];
  for (const harness of stats.supervisor.byHarness) {
    if (harness.usage === undefined) continue;
    for (const [key, value] of Object.entries(harness.usage)) {
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      metrics.push({ id: `supervisor:${harness.harness}:${key}`, label: `Supervisor ${harness.harness} ${key}`, value, unit: key.toLowerCase().includes("cost") ? "USD" : "tokens", source: "settled supervisor episode records", exactness: "settled" });
    }
  }
  const pathNodes = topology.path === undefined ? undefined : new Set(topology.path.map((visit) => visit.stageId));
  return {
    schemaVersion: 1, frameId: `${state.runId}:${state.stateRevision}:${observedAt}`, observedAt,
    run: {
      id: state.runId, graph: state.definition.graphId, status: state.status, controllerRevision: String(state.stateRevision),
      currentStage: state.current.stageId, currentAttempt: state.current.attempt, blocker: state.status === "succeeded" ? null : questionBlocker(state),
      ...(pendingApprovals(state).length > 0 ? { approvals: pendingApprovals(state) } : {}),
      ...(state.status === "succeeded" && state.outcome !== undefined ? { outcome: { ...state.outcome } } : {}),
      ...(state.runBase !== undefined && state.runBase.moves.length > 0 ? { integratedBase: describeBaseMoves(state.runBase.moves)! } : {}),
    },
    sources: [
      { id: "controller", status: "available", observedAt, revision: String(state.stateRevision) },
      { id: "traversal", status: traversal.path === undefined ? "unavailable" : "available", observedAt, ...(traversal.detail === undefined ? {} : { detail: traversal.detail }) },
      { id: "live-output", status: "unavailable", observedAt: null, detail: "settled session records are available; live harness output is not uniformly reported" },
      { id: "process", status: "unavailable", observedAt: null, detail: "process measurements are supplied by the hub's launch cgroup" },
    ],
    topology,
    stages: state.definition.stages.map((stage) => {
      // Match Controller.inspect: receipt validity off the live path is not accepted run progress.
      const onPath = pathNodes?.has(stage.id);
      const accepted = onPath === undefined ? null : onPath && nodeAccepted(state, stage.id);
      const active = state.status === "running" && stage.id === state.current.stageId;
      return {
        id: stage.id, name: stage.name, status: active ? "running" : onPath === false ? "off-path" : accepted === null ? "unknown" : accepted ? "accepted" : "unaccepted", accepted,
        attempt: stage.id === state.current.stageId ? state.current.attempt : stats.stages.find((row) => row.stageId === stage.id)?.attempts ?? null,
        requirement: stage.requirementIds.map((id) => state.definition.requirements.find((r) => r.id === id)?.statement ?? id).join("; "),
        path: pathNodes === undefined ? "unknown" : pathNodes.has(stage.id) ? "on-path" : "off-path",
        entry: topology.nodes.find((node) => node.id === stage.id)?.entry ?? "normal",
        ...(traversal.counts === undefined ? {} : { visits: traversal.counts.get(stage.id) ?? 0 }),
        ...(topology.nodes.find((node) => node.id === stage.id)?.maxVisits === undefined ? {} : { maxVisits: topology.nodes.find((node) => node.id === stage.id)!.maxVisits! }),
      };
    }),
    jobs, activity,
    usage: {
      metrics,
      budgets: stats.budgets.map((budget) => ({ label: `${budget.budget} (${budget.exactness})`, used: budget.used ?? null, limit: budget.granted ?? null, unit: budget.budget.endsWith("Ms") ? "ms" : "count" })),
      coverage: "Controller budget ledger and the run's cost ledger (every agent job's and supervisor turn's reported usage); a run that predates the cost ledger shows its tokens and interventions as unknown, not zero.",
    },
    output: (state.agentSessions ?? []).filter((session) => session.summary !== undefined).map((session, i) => ({
      operationId: session.operationId, attempt: session.attempt, sequence: i, observedAt: session.settledAt, kind: "message", text: session.summary!,
    })),
  };
}

/**
 * The run's cost (docs/design-typescript-core.md §10.1) as usage-panel metrics: tokens over every agent
 * job and supervisor turn with their coverage, reported cost, interventions and wall time. Unknown is null.
 */
export function costMetrics(cost: RunCostSummary): MonitorMetric[] {
  const unknown = "not recorded: the run predates the cost ledger";
  const scope = cost.source === "partial ledger" ? `; since ${cost.since} only` : "";
  const coverage = cost.coverage === undefined ? unknown
    : `run cost ledger: usage reported by ${cost.coverage.jobs.reported} of ${cost.coverage.jobs.ran} agent jobs and ${cost.coverage.supervisorTurns.reported} of ${cost.coverage.supervisorTurns.ran} supervisor turns (${cost.tokens.exactness}${scope})`;
  const tokens = (id: string, label: string, figure: { total: number } | undefined): MonitorMetric => ({ id, label, value: figure?.total ?? null, unit: "tokens", source: coverage, ...(figure !== undefined ? { exactness: "settled" as const } : {}) });
  const c = cost.cost;
  const w = cost.wall;
  const wall = (id: string, label: string, value: number | undefined): MonitorMetric => ({
    id, label, value: value ?? null, unit: "ms",
    source: value === undefined ? (w.totalMs === undefined ? "unknown: the run records no start" : "not known until the run stops") : `intake to ${cost.outcome.status === "running" ? "now" : "the run's end"}; running is the active clock (${w.exactness})`,
    ...(value !== undefined ? { exactness: w.exactness === "exact" ? "settled" as const : "estimated" as const } : {}),
    ...(w.from !== undefined && w.to !== undefined ? { window: { from: w.from, to: w.to } } : {}),
  });
  return [
    tokens("tokens", "All-job token usage", cost.tokens.total),
    tokens("tokens:jobs", "Agent job tokens", cost.tokens.jobs),
    tokens("tokens:supervisor", "Supervisor tokens", cost.tokens.supervisor),
    { id: "cost-usd", label: "Reported cost", value: c?.costUsd ?? null, unit: "USD",
      source: c === undefined ? unknown : `reported by the harnesses for ${c.reported} of ${c.of} agent jobs and supervisor turns; never estimated${scope}`,
      ...(c?.costUsd !== undefined ? { exactness: "reported" as const } : {}) },
    { id: "interventions", label: "Operator interventions", value: cost.interventions.count ?? null, unit: "count",
      source: cost.interventions.count === undefined ? unknown : `run cost ledger (${cost.interventions.exactness}${scope}); ${cost.interventions.resumes} resumes recorded, automatic ones included`,
      ...(cost.interventions.count !== undefined ? { exactness: "settled" as const } : {}) },
    wall("wall-ms", "Wall time", w.totalMs),
    wall("running-ms", "Running", w.runningMs),
    wall("not-running-ms", "Not running (stopped, queued or down)", w.notRunningMs),
  ];
}

interface TraversalProjection {
  path?: MonitorTopology["path"];
  sideVisit?: MonitorTopology["sideVisit"];
  counts?: Map<string, number>;
  detail?: string;
}

/** Project recorded visits, or explicitly label the owning controller's legacy migration view. */
function traversalOf(state: DurableRunState): TraversalProjection {
  if (state.path === undefined && state.visits === undefined && state.sideVisit === undefined) {
    return {
      path: livePath(state).map(visit => ({ stageId: visit.stageId, attempt: visit.attempt })),
      detail: "Live path derived by the owning controller from legacy state; historical visit IDs, counts and side visits were not recorded.",
    };
  }
  const unknown = { detail: "Persisted traversal is incomplete or inconsistent; path acceptance is unknown." };
  if (!Array.isArray(state.visits) || !Array.isArray(state.path) || state.path.length === 0) return unknown;
  const knownStages = new Set(state.definition.stages.map(stage => stage.id));
  const visits = new Map<number, NonNullable<DurableRunState["visits"]>[number]>();
  const counts = new Map<string, number>();
  for (const record of state.visits) {
    if (typeof record !== "object" || record === null || typeof record.seq !== "number" || !Number.isInteger(record.seq) || record.seq < 1 ||
      typeof record.stageId !== "string" || !knownStages.has(record.stageId) || typeof record.attempt !== "number" || !Number.isInteger(record.attempt) || record.attempt < 1 || visits.has(record.seq)) return unknown;
    visits.set(record.seq, record);
    counts.set(record.stageId, (counts.get(record.stageId) ?? 0) + 1);
  }
  if (!state.path.every(seq => typeof seq === "number" && visits.has(seq))) return { ...unknown, counts };
  const path = livePath(state);
  const supervisorOnly = new Set(state.definition.stages.filter(stage => stage.entry === "supervisor").map(stage => stage.id));
  if (new Set(path.map(visit => visit.stageId)).size !== path.length || path.some(visit => visit.ended !== undefined || supervisorOnly.has(visit.stageId))) return { ...unknown, counts };
  const result: TraversalProjection = { counts, path: path.map(visit => ({ stageId: visit.stageId, visit: visit.seq, attempt: visit.attempt })) };
  if (state.sideVisit !== undefined) {
    const side = visits.get(state.sideVisit);
    if (side === undefined || side.ended !== undefined || !supervisorOnly.has(side.stageId) || state.path.includes(side.seq)) return { ...unknown, counts };
    result.sideVisit = { stageId: side.stageId, visit: side.seq };
  } else result.sideVisit = null;
  return result;
}

function topologyOf(state: DurableRunState, traversal: TraversalProjection): MonitorTopology {
  const normalized = normalizeTopology(state.definition);
  const source = normalized.implicit ? "implicit" : "declared";
  const nodes = state.definition.stages.map(stage => ({ id: stage.id, label: stage.name,
    entry: stage.entry === "supervisor" ? "supervisor" as const : "normal" as const,
    ...(stage.maxVisits === undefined ? {} : { maxVisits: stage.maxVisits }) }));
  const edges: MonitorTopology["edges"] = normalized.edges.map((edge, i) => {
      if (typeof edge !== "object" || edge === null || !("from" in edge) || !("to" in edge) || typeof edge.from !== "string" || typeof edge.to !== "string") throw new Error("owning runtime returned malformed topology edge");
      return { id: `${source}:${i}`, from: edge.from, to: edge.to };
    });
  return { revision: stableHash({ nodes, edges }), source, nodes, edges,
    current: state.current.stageId,
    ...(traversal.path === undefined ? {} : { path: traversal.path }),
    ...(traversal.sideVisit === undefined ? {} : { sideVisit: traversal.sideVisit }),
    start: normalized.start, terminal: normalized.terminal,
  };
}

/** An owning-runtime observation that failed only because the run's state.json does not exist yet. */
export function stateNotWritten(error: string | undefined): boolean {
  return error !== undefined && /ENOENT/.test(error) && /state\.json/.test(error);
}

function withoutOutcome(run: MonitorSnapshot["run"]): MonitorSnapshot["run"] {
  const { outcome: _outcome, approvals: _approvals, ...rest } = run;
  return rest;
}

export function withHubSnapshot(snapshot: MonitorSnapshot | undefined, submission: HubSubmission, status: HubStatus, now = new Date().toISOString(), unavailable?: string, request: { graph?: string } = {}): MonitorSnapshot {
  // While a launch is active the hub's scheduling state is current; the controller's last
  // record may predate the launch (a resumed run still reads "stopped" until its first save).
  const launching = submission.launch !== undefined && (submission.state === "starting" || submission.state === "running");
  // With no launch active nothing runs, so the hub's state is the status: a killed
  // controller's record still reads "running" while the submission waits or is blocked.
  const idle = submission.launch === undefined && submission.generation > 0 && !["starting", "running", "stopping"].includes(submission.state);
  const starting = snapshot === undefined && launching && (unavailable === undefined || stateNotWritten(unavailable));
  const base: MonitorSnapshot = snapshot ?? {
    schemaVersion: 1, frameId: `${submission.id}:${now}`, observedAt: now,
    run: { id: submission.runId, status: submission.generation === 0 && submission.launch === undefined ? "not-created" : starting ? "starting" : idle ? submission.state : "unknown" }, sources: [],
  };
  const superseded = snapshot !== undefined && (launching ? snapshot.run.status !== "running" : idle && snapshot.run.status !== submission.state) ? snapshot.run.status : undefined;
  const controllerDetail = starting ? "starting: run state not written yet" : unavailable ?? (submission.generation === 0 ? "run has not started" : "owning-runtime observation unavailable");
  // An active launch supersedes the earlier stop's blocker; an idle submission keeps the run's
  // (an approval it waits on) unless the hub has its own. A succeeded run has none.
  // A launch the hub's watchdog is stopping (§6.3) says why while it drains.
  // The hub's record of the run's own stop is a bounded copy of it: the run's whole blocker is shown instead when the run's view has it.
  const runStop = submission.blocker !== undefined && submission.observation?.blocker !== undefined && snapshot !== undefined && typeof base.run.blocker === "string"
    && submission.blocker === hubStopBlocker(submission.id, submission.observation.blocker) && base.run.blocker.startsWith(submission.observation.blocker.split("\n")[0]!);
  const stopBlocker = submission.state === "succeeded" ? null : runStop ? base.run.blocker! : submission.blocker ?? submission.launch?.watchdog?.detail ?? (superseded !== undefined && launching ? null : base.run.blocker ?? null);
  // A stop the controller classes a possible defect (docs/design-run-hub.md §8.1) is shown as such, to be triaged as a bug first.
  const possibleDefect = submission.state === "blocked" && submission.observation?.continuation?.kind === "operator" && submission.observation.continuation.cause === "possible-defect";
  const blocker = possibleDefect && stopBlocker !== null && !/^possible defect/i.test(stopBlocker) ? `possible defect: ${stopBlocker}` : stopBlocker;
  // The approvals a blocked submission waits on, as declared: the run's own view, else the hub's last observation of it.
  // Shown only while the run's stop is the submission's blocker (no launch has superseded it).
  const pendingApproval = submission.state === "succeeded" || (superseded !== undefined && launching) ? undefined : base.run.approvals ?? submission.observation?.approvals;
  const approvals = pendingApproval !== undefined && pendingApproval.length > 0 ? pendingApproval : undefined;
  // A succeeded run's plugin-defined outcome (a skip, say): the hub's record of it, else the run's; none for any other state.
  const outcome = submission.state === "succeeded" ? submissionOutcome(submission) ?? base.run.outcome ?? null : null;
  // What the latest finished launch's cgroup recorded at its end (§6.2): its peak once the live cgroup is gone.
  const usage = withRecordedMemory(base.usage, submission);
  const record = submission.lastLaunchMemory;
  // A launch whose run is final while its processes still exit (§6.3): when the run ended, shown at once.
  const exiting = submissionExiting(submission);
  // The run-complete line is dated by the hub's own record of when the submission succeeded.
  const activity = base.activity?.map((event) => (event.id === "run-settled" && submission.state === "succeeded" ? { ...event, observedAt: submission.updatedAt } : event));
  return {
    ...base, ...(activity !== undefined ? { activity } : {}), frameId: `${base.frameId}:hub:${submission.updatedAt}`, observedAt: now,
    ...(usage !== undefined ? { usage } : {}),
    run: { ...withoutOutcome(base.run), ...(base.run.graph === undefined && request.graph !== undefined ? { graph: request.graph } : {}), ...(superseded !== undefined ? { status: submission.state } : {}), submissionId: submission.id, nextEligibleAt: submission.eligibleAt ?? null, blocker, ...(outcome !== null ? { outcome } : {}), ...(approvals !== undefined ? { approvals } : {}) },
    sources: [
      ...base.sources.map((source) => {
        const marked = unavailable !== undefined && source.status === "available" ? { ...source, status: "stale" as const, detail: unavailable } : source;
        return superseded !== undefined && source.id === "controller"
          ? { ...marked, detail: `${marked.detail ? `${marked.detail}; ` : ""}last recorded ${superseded}; ${launching ? `the hub's launch is ${submission.state}` : `no launch is active; the hub's submission is ${submission.state}`}` }
          : marked;
      }),
      ...(snapshot === undefined ? [{ id: "controller", status: "unavailable" as const, observedAt: null, detail: controllerDetail }] : []),
      { id: "hub", status: "available", observedAt: now, revision: submission.updatedAt, ...(submission.launch?.watchdog !== undefined ? { detail: `watchdog: ${submission.launch.watchdog.detail}` } : {}) },
      ...(record !== undefined ? [{ id: "launch-memory-record", status: "available" as const, observedAt: record.recordedAt, detail: `launch ${record.launchId}'s cgroup, recorded at its end` }] : []),
    ],
    hub: { occupied: status.occupiedSlots, limit: status.maxConcurrentRuns, queued: status.submissions.filter((item) => item.state === "queued").length, state: submission.state, observationId: submission.updatedAt, ...(exiting !== undefined ? { exiting } : {}), ...(submission.input.base !== undefined ? { base: describeRunBase(submission.input.base) } : {}) },
  };
}
