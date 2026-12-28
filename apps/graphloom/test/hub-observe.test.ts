// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import path from "node:path";
import os from "node:os";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { livePath, loadRunState, managedObservation, nodeAccepted, type DurableRunState, type VisitRecord } from "@graphloom/controller";
import { hubStopBlocker, type HubStatus, type HubSubmission } from "@graphloom/sdk";
import { projectPanels, renderPanels } from "@graphloom/monitor";
import { observeOwnedRun, snapshotOf, withHubSnapshot } from "../src/hub-observe.js";
import { formatHubList, formatHubSearch, formatHubStatus, listFilter } from "../src/hub-cli.js";
import { runStats } from "../src/stats.js";

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/stats/395ec998-6e4");
const observedAt = "2026-11-20T12:00:00.000Z";
const hubAt = "2026-11-20T12:00:05.000Z";
async function state(): Promise<DurableRunState> { return loadRunState(fixture); }
function submission(): HubSubmission {
  return {
    id: "submission-1", runId: "run-1", hubId: "hub-1", acceptedAt: observedAt, updatedAt: hubAt,
    requestDigest: "request", contentDigest: "content", desiredAction: "execute", state: "queued", queueSequence: 1,
    generation: 0, automaticResumes: 0, failureRepeats: 0, progressRevision: 0, journalBytes: 0,
    retry: { automatic: true, maxAutomaticResumes: 2, maxElapsedMs: 60000, baseDelayMs: 1000, maxDelayMs: 10000 },
    input: { taskPath: "/task.yaml", taskFile: "/hub/task.yaml", repoPath: "/repo", baseCommit: "base", bundlePath: "/bundle", bundleDigest: "bundle", runtimePath: "/runtime", runtimeDigest: "runtime" },
  };
}
function hub(item: HubSubmission): HubStatus { return { hubId: "hub-1", maxConcurrentRuns: 3, occupiedSlots: 2, submissions: [item] }; }
function visit(seq: number, stageId: string, attempt: number, entered: VisitRecord["entered"] = "edge"): VisitRecord {
  return { seq, stageId, attempt, entered, generation: 0, operation: "test-fixture" };
}

describe("owning-runtime monitoring projection", () => {
  it("keeps a terminal execution observation when newer topology presentation cannot be projected", async () => {
    const run = await state(); run.status = "succeeded";
    Object.assign(run.definition, { edges: [{ from: "fix", to: null }] });
    const directory = await mkdtemp(path.join(os.tmpdir(), "gl-observation-"));
    try {
      await writeFile(path.join(directory, "state.json"), JSON.stringify(run));
      const result = await observeOwnedRun(directory);
      expect(result.observation).toMatchObject({ protocolVersion: 1, status: "succeeded", continuation: { kind: "complete" } });
      expect(result.snapshot).toBeUndefined(); expect(result.monitoringError).toMatch(/topology/);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("omits panel projection for execution polling even when presentation is invalid", async () => {
    const run = await state(); run.status = "succeeded";
    Object.assign(run.definition, { edges: [{ from: "fix", to: null }] });
    const directory = await mkdtemp(path.join(os.tmpdir(), "gl-execution-observation-"));
    try {
      await writeFile(path.join(directory, "state.json"), JSON.stringify(run));
      const result = await observeOwnedRun(directory, true);
      expect(result.observation.continuation).toEqual({ kind: "complete" });
      expect(Object.keys(result)).toEqual(["observation"]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("keeps authoritative completion below the child transport cap for a large settled job history", async () => {
    const run = await state(); run.status = "succeeded";
    const session = run.agentSessions![0]!;
    run.agentSessions = Array.from({ length: 16_000 }, (_, i) => ({ ...session, operationId: `operation-${i}`, summary: "x".repeat(200) }));
    const directory = await mkdtemp(path.join(os.tmpdir(), "gl-observation-"));
    try {
      await writeFile(path.join(directory, "state.json"), JSON.stringify(run));
      const result = await observeOwnedRun(directory);
      expect(result.observation).toMatchObject({ status: "succeeded", continuation: { kind: "complete" } });
      expect(result.snapshot).toBeUndefined(); expect(result.monitoringError).toContain("transport budget");
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(4096);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("shows what a graph said when a run completed (its stop's blocker, a succeeded run's one free line) as the activity panel's last line", async () => {
    const run = await state(); run.status = "succeeded"; run.stopReason = "complete";
    run.blocker = "janitor report: report-only: would archive 5, purge 2 and remove 3 container(s); 1 purge(s) blocked by the hub; findings: docker-unavailable";
    const frame = snapshotOf(run, observedAt);
    expect(frame.run.blocker).toBeNull();
    expect(frame.activity!.find((x) => x.id === "run-settled")).toEqual({ id: "run-settled", observedAt: expect.any(String), kind: "run-complete", summary: `complete: ${run.blocker}` });
    const [panel] = projectPanels(frame, { kinds: ["activity"] }) as unknown as [{ content: { events: { summary: string }[] } }];
    expect(panel.content.events.map((e) => e.summary).join("\n")).toContain("1 purge(s) blocked by the hub");
    // A completion that says nothing ("none", or no blocker at all) adds no line.
    for (const blocker of ["none", undefined]) {
      const quiet = await state(); quiet.status = "succeeded"; quiet.stopReason = "complete";
      if (blocker === undefined) delete quiet.blocker; else quiet.blocker = blocker;
      expect(snapshotOf(quiet, observedAt).activity!.some((a) => a.id === "run-settled")).toBe(false);
    }
    // A run that is not complete shows its blocker in the overview already, not twice.
    const stopped = await state(); stopped.status = "stopped"; stopped.stopReason = "budgets exhausted"; stopped.blocker = "no jobs left";
    expect(snapshotOf(stopped, observedAt).activity!.some((a) => a.id === "run-settled")).toBe(false);
  });

  it("names how to answer a final supervisor stop that asked no question of its own, and leaves a stop that asked one as written (core §19)", async () => {
    const legacy = await state(); legacy.status = "stopped"; legacy.stopReason = "Blocked on a user design ruling"; legacy.blocker = "the role grants are the maintainer's call";
    legacy.stopClass = { by: "supervisor", retryable: false, reason: "Blocked on a user design ruling" };
    expect(snapshotOf(legacy, observedAt).run.blocker).toBe(`the role grants are the maintainer's call Answer it as question stop: graphloom resume ${legacy.runId} --answer stop --text "<answer>"; or decline: graphloom resume ${legacy.runId} --decline stop --reason "<why>"`);
    expect(managedObservation(legacy).continuation).toMatchObject({ kind: "operator", cause: "possible-defect" });
    const asked = await state(); asked.status = "stopped"; asked.stopReason = "needs maintainer decision"; asked.blocker = "grain. Answer: graphloom hub resume s --answer grain --text \"<answer>\"";
    asked.stopClass = { by: "supervisor", retryable: false, reason: "needs maintainer decision", question: { id: "grain", text: "q", askedAt: observedAt, resumeCommand: "graphloom hub resume s" } };
    expect(snapshotOf(asked, observedAt).run.blocker).toBe(asked.blocker);
  });

  it("shows a stop's pending approval with its inputs, as declared, in the observation, the hub's overview panel and its JSON, and the whole blocker", async () => {
    const run = await state(); run.status = "stopped"; run.stopReason = "a ruling needs the operator";
    run.stopClass = { by: "graph", retryable: false, reason: "a ruling needs the operator" };
    const pick = { id: "pick", stageId: "decide", description: "Pick a side", inputs: [{ name: "item", pattern: "[A-Z][0-9]+", required: true, description: "The item the blocker names" }, { name: "note" }] };
    run.definition = { ...run.definition, approvals: [pick, { id: "other" }] };
    run.blocker = ["The point is A7.", "Rule on it: graphloom hub resume submission-1 --approve pick --input item=A7", ...Array.from({ length: 4 }, (_, i) => `Case ${i}: ${"c".repeat(900)}`)].join("\n");
    const observation = managedObservation(run);
    expect(observation.approvals).toEqual([pick]);
    // The run's blocker fits the observation whole here; the hub keeps its own copy bounded at a line boundary.
    expect(observation.blocker).toBe(run.blocker);
    const item = submission(); item.state = "blocked"; item.generation = 1; item.observation = observation;
    item.blocker = hubStopBlocker(item.id, run.blocker);
    expect(item.blocker).toMatch(/…\(clipped; graphloom hub inspect submission-1 shows the whole blocker\)$/);
    const frame = withHubSnapshot(snapshotOf(run, observedAt), item, hub(item), hubAt);
    // hub inspect shows the run's whole blocker, not the hub's bounded copy, and the approval as data.
    expect(frame.run).toMatchObject({ blocker: run.blocker, approvals: [pick] });
    const text = (await renderPanels(projectPanels(frame, { kinds: ["overview"] }), { format: "text", width: 200, noColor: true })).output;
    expect(text).toContain("Approval pick (stage decide): Pick a side");
    expect(text).toContain("--input item=<value>: required; matches [A-Z][0-9]+; The item the blocker names");
    expect(text).toContain("--input note=<value>: optional");
    expect(text).toContain("approve: graphloom hub resume submission-1 --approve pick --input item=<[A-Z][0-9]+> [--input note=<note>]");
    const json = JSON.parse((await renderPanels(projectPanels(frame, { kinds: ["overview"] }), { format: "json", width: 200 })).output) as unknown;
    expect(JSON.stringify(json)).toContain('"approvals":[{"id":"pick"');
    // Without a snapshot (the owning runtime unavailable), the hub's last observation still names it.
    expect(withHubSnapshot(undefined, item, hub(item), hubAt).run.approvals).toEqual([pick]);
    // Nothing pending on a run that is not stopped on it.
    const moving = await state(); moving.status = "running";
    expect(managedObservation(moving).approvals).toBeUndefined();
  });

  it("dates the run-complete line by a stable time, not by when the panel was drawn", async () => {
    const run = await state(); run.status = "succeeded"; run.stopReason = "complete"; run.blocker = "janitor report: report-only: would archive 1";
    const dateOf = (frame: ReturnType<typeof snapshotOf>) => frame.activity!.find((a) => a.id === "run-settled")!.observedAt;
    // From the run state alone: its latest recorded settle time, the same whenever it is observed.
    const latest = [...(run.agentSessions ?? []).map((x) => x.settledAt), ...(run.remedies ?? []).map((x) => x.at)].sort().at(-1)!;
    expect(dateOf(snapshotOf(run, "2026-11-21T00:00:00.000Z"))).toBe(latest);
    expect(dateOf(snapshotOf(run, "2027-01-01T00:00:00.000Z"))).toBe(latest);
    // Through the hub: the submission's own updatedAt, the moment the hub recorded it succeeded.
    const item = submission(); item.state = "succeeded"; item.updatedAt = "2026-11-20T11:59:00.000Z";
    for (const now of ["2026-11-21T00:00:00.000Z", "2027-02-02T00:00:00.000Z"]) {
      expect(dateOf(withHubSnapshot(snapshotOf(run, now), item, hub(item), now))).toBe("2026-11-20T11:59:00.000Z");
    }
  });

  it("shows each unsettled job of a batch in flight as a job of its own, in index order", async () => {
    const run = await state();
    run.status = "running";
    const job = (i: number) => ({ stageId: "review", kind: "agent" as const, purpose: "diagnostic" as const, readOnly: true, instruction: `probe-${i}` });
    run.pendingBatch = {
      decisionId: "op-9-abcd", stageId: "review", limit: 2, size: 3,
      entries: [1, 2].map((i) => ({ index: i, operationId: `op-9-abcd#${i}`, generation: run.generation, stageId: "review", job: job(i), status: i === 1 ? "pending" as const : "waiting" as const })),
    };
    const jobs = snapshotOf(run, observedAt).jobs!.filter((j) => j.id.startsWith("op-9-abcd#"));
    expect(jobs.map((j) => [j.id, j.status, j.instruction])).toEqual([["op-9-abcd#1", "pending", "probe-1"], ["op-9-abcd#2", "waiting", "probe-2"]]);
  });

  it("separates accepted receipts from running work and preserves recorded operation attempts", async () => {
    const run = await state();
    run.status = "running";
    run.current = { stageId: "review", attempt: 9 };
    const before = structuredClone(run);
    const snapshot = snapshotOf(run, observedAt);
    expect(snapshot.stages?.find(stage => stage.id === "review")).toMatchObject({ status: "running", accepted: true, attempt: 9 });
    // Every job the run recorded, as stats counts them (the usage panel's jobs), command jobs included.
    const counted = runStats(run).stages.reduce((sum, stage) => sum + stage.jobs.total, 0);
    expect(snapshot.jobs).toHaveLength(counted);
    expect(snapshot.jobs!.filter(job => job.label?.startsWith("command"))).toHaveLength(runStats(run).stages.reduce((sum, stage) => sum + stage.jobs.command, 0));
    expect(snapshot.jobs!.filter(job => job.label?.startsWith("command")).length).toBeGreaterThan(0);
    expect(snapshot.jobs!.find(job => job.label?.startsWith("command"))).toMatchObject({ status: "settled", evidence: [expect.any(String)] });
    for (const session of run.agentSessions!) expect(snapshot.jobs?.find(job => job.id === session.operationId)).toMatchObject({ stageId: session.stageId, attempt: session.attempt, status: session.status });
    expect(snapshot.jobs?.some(job => job.attempt === 9)).toBe(false);
    expect(run).toEqual(before);
    run.receipts = run.receipts.map(receipt => ({ ...receipt, valid: receipt.stageId !== "review" && receipt.valid }));
    expect(snapshotOf(run, observedAt).stages?.find(stage => stage.id === "review")).toMatchObject({ status: "running", accepted: false });
  });

  it("labels supervisor settlement counters without inventing all-job totals, rates or context", async () => {
    const run = await state();
    run.supervisorEpisodes = [{
      episodeId: "ep-recorded", turn: 1, runId: run.runId, at: "2026-11-20T11:59:00.000Z",
      input: { trigger: { code: "stalled", message: "retry requested" }, view: { runId: run.runId, task: { request: "fixture" }, current: run.current, receipts: [], evidence: [], outstanding: [], budgets: run.budgets, validatorBindings: [], generation: run.generation, stateRevision: run.stateRevision, activeVersion: run.activeVersion } },
      toolCalls: [], admission: { rejections: [], outcome: "admitted" }, providerCalls: 1, harness: "codex",
      usage: { inputTokens: 40, outputTokens: 20, costUsd: 0.000001 },
    }];
    const snapshot = snapshotOf(run, observedAt);
    expect(snapshot.usage?.metrics.find(metric => metric.id === "tokens")).toMatchObject({ value: null, label: "All-job token usage" });
    expect(snapshot.usage?.metrics.find(metric => metric.id === "supervisor:codex:outputTokens")).toMatchObject({ value: 20, unit: "tokens", exactness: "settled", source: "settled supervisor episode records" });
    expect(snapshot.usage?.metrics.find(metric => metric.id === "supervisor:codex:costUsd")).toMatchObject({ value: 0.000001, unit: "USD", exactness: "settled" });
    expect(snapshot.usage?.series).toBeUndefined();
    expect(snapshot.usage?.context).toBeUndefined();
    expect(snapshot.sources).toContainEqual(expect.objectContaining({ id: "live-output", status: "unavailable", observedAt: null }));
  });

  it("shows every job's and the supervisor's tokens with their coverage, reported cost, interventions and wall time, and carries them in the observation (docs §10.1)", async () => {
    const run = await state();
    const tally = (count: number, withUsage: number, withCost: number, tokens: [number, number, number, number], costUsd: number) =>
      ({ count, withUsage, withCost, inputTokens: tokens[0], outputTokens: tokens[1], cacheReadTokens: tokens[2], cacheWriteTokens: tokens[3], costUsd });
    run.runCost = {
      since: "intake",
      jobs: tally(3, 2, 1, [6_200, 1_000, 49_000, 2_000], 0.42),
      supervisor: tally(1, 1, 0, [800, 100, 0, 0], 0),
      interventions: { count: 2, byKind: { answer: 1, resume: 1 } },
      stoppedAt: "2026-10-18T11:43:22.301Z",
    };
    run.budgetUsage = { ...run.budgetUsage!, since: "intake" };
    const metrics = snapshotOf(run, observedAt).usage!.metrics;
    const metric = (id: string) => metrics.find((m) => m.id === id);
    expect(metric("tokens")).toMatchObject({ label: "All-job token usage", value: 59_100, unit: "tokens", exactness: "settled", source: "run cost ledger: usage reported by 2 of 3 agent jobs and 1 of 1 supervisor turns (lower bound)" });
    expect(metric("tokens:jobs")).toMatchObject({ value: 58_200 });
    expect(metric("tokens:supervisor")).toMatchObject({ value: 900 });
    expect(metric("cost-usd")).toMatchObject({ value: 0.42, unit: "USD", exactness: "reported", source: "reported by the harnesses for 1 of 4 agent jobs and supervisor turns; never estimated" });
    expect(metric("interventions")).toMatchObject({ value: 2, unit: "count" });
    const wallMs = Date.parse("2026-10-18T11:43:22.301Z") - Date.parse("2026-10-18T04:34:24.311Z");
    expect(metric("wall-ms")).toMatchObject({ value: wallMs, unit: "ms", exactness: "settled" });
    expect(metric("running-ms")!.value! + metric("not-running-ms")!.value!).toBeLessThanOrEqual(wallMs);
    const panel = (await renderPanels(projectPanels(snapshotOf(run, observedAt), { kinds: ["usage"] }), { format: "text", width: 240, noColor: true })).output;
    expect(panel).toContain("All-job token usage: 59100 tokens; settled; source run cost ledger: usage reported by 2 of 3 agent jobs and 1 of 1 supervisor turns (lower bound)");
    // The observation the hub keeps (and `hub list --json` shows) carries the same figures, flat.
    expect(managedObservation(run).cost).toEqual({
      tokens: { input: 7_000, output: 1_100, cacheRead: 49_000, cacheWrite: 2_000, total: 59_100 }, tokensComplete: false,
      costUsd: 0.42, costComplete: false, interventions: 2, wallMs, runningMs: expect.any(Number), since: "intake",
    });

    // A run that predates the ledger: unknown, not zero, in the panel and the observation alike.
    const old = await state();
    const legacy = snapshotOf(old, observedAt).usage!.metrics;
    for (const id of ["tokens", "tokens:jobs", "tokens:supervisor", "cost-usd", "interventions"]) {
      expect(legacy.find((m) => m.id === id), id).toMatchObject({ value: null, source: "not recorded: the run predates the cost ledger" });
    }
    expect(managedObservation(old).cost).toMatchObject({ tokens: null, costUsd: null, interventions: null, since: null });
  });

  it("labels the owning controller's derived legacy path without inventing recorded visit history", async () => {
    const run = await state();
    const snapshot = snapshotOf(run, observedAt);
    expect(snapshot.topology).toMatchObject({ source: "implicit" });
    expect(snapshot.topology?.edges.map(edge => [edge.from, edge.to])).toEqual([["fix", "review"], ["review", "fix"]]);
    expect(snapshot.topology?.path).toEqual(livePath(run).map(({ stageId, attempt }) => ({ stageId, attempt })));
    expect(snapshot.topology?.sideVisit).toBeUndefined();
    expect(snapshot.stages?.every(stage => stage.visits === undefined)).toBe(true);
    expect(snapshot.sources.find(source => source.id === "traversal")).toMatchObject({ status: "available", detail: expect.stringContaining("derived by the owning controller") });
    expect(snapshot.jobs?.every(job => job.sessions?.every(ref => typeof ref === "string" && ref.length > 0) ?? true)).toBe(true);
  });

  it("projects recorded path/visits without confusing supporting current work with the tail", async () => {
    const run = await state();
    run.definition = { ...run.definition, edges: [{ from: "fix", to: "review" }, { from: "review", to: "fix" }], start: "fix", terminal: ["review"] };
    run.current = { stageId: "fix", attempt: 4 };
    run.visits = [{ ...visit(1, "fix", 3, "start"), ended: "replaced by reentry of fix" }, { ...visit(2, "review", 3), ended: "replaced by reentry of fix" }, visit(3, "fix", 4, "reenter"), visit(4, "review", 4)];
    run.path = [3, 4];
    const snapshot = snapshotOf(run, observedAt);
    expect(snapshot.topology).toMatchObject({ source: "declared", current: "fix", path: [{ stageId: "fix", visit: 3, attempt: 4 }, { stageId: "review", visit: 4, attempt: 4 }], sideVisit: null });
    expect(snapshot.stages?.find(stage => stage.id === "fix")).toMatchObject({ visits: 2, path: "on-path" });
    expect(snapshot.stages?.find(stage => stage.id === "review")).toMatchObject({ accepted: true, path: "on-path" });
  });

  it("matches path acceptance after reentry and keeps supervisor side visits separate from graph branches", async () => {
    const run = await state();
    const requirement = run.definition.requirements[0]!;
    run.definition = { ...run.definition,
      stages: [...run.definition.stages, { id: "branch", name: "Unused branch", requirementIds: ["branch-check"] }, { id: "repair", name: "Repair", entry: "supervisor", maxVisits: 3, requirementIds: ["repair-check"] }],
      requirements: [...run.definition.requirements, { ...requirement, id: "branch-check" }, { ...requirement, id: "repair-check" }],
      edges: [{ from: "fix", to: "review" }, { from: "fix", to: "branch" }, { from: "branch", to: "review" }, { from: "review", to: "fix" }, { from: "repair", to: "fix" }],
      start: "fix", terminal: ["review"],
    };
    const receipt = run.receipts.find(item => item.valid)!;
    run.receipts.push({ ...receipt, id: "branch-receipt", stageId: "branch", requirementId: "branch-check" }, { ...receipt, id: "repair-receipt", stageId: "repair", requirementId: "repair-check" });
    run.status = "running";
    run.current = { stageId: "repair", attempt: 1 };
    run.visits = [{ ...visit(1, "fix", 1, "start"), ended: "replaced by reentry of fix" }, { ...visit(2, "review", 1), ended: "replaced by reentry of fix" }, visit(3, "fix", 2, "reenter"), { ...visit(4, "repair", 1, "enter"), from: 3 }];
    run.path = [3]; run.sideVisit = 4; run.openAttempt = { fix: true };
    const snapshot = snapshotOf(run, observedAt);
    expect(snapshot.topology).toMatchObject({ source: "declared", path: [{ stageId: "fix", visit: 3, attempt: 2 }], sideVisit: { stageId: "repair", visit: 4 }, current: "repair" });
    expect(snapshot.topology?.edges.map(edge => ({ from: edge.from, to: edge.to }))).toEqual(run.definition.edges);
    expect(snapshot.topology?.edges.some(edge => edge.to === "repair")).toBe(false);
    expect(snapshot.stages?.find(stage => stage.id === "fix")).toMatchObject({ accepted: false, status: "unaccepted", path: "on-path", visits: 2 });
    expect(nodeAccepted(run, "branch")).toBe(true);
    expect(snapshot.stages?.find(stage => stage.id === "branch")).toMatchObject({ accepted: false, status: "off-path", path: "off-path", visits: 0 });
    expect(snapshot.stages?.find(stage => stage.id === "review")).toMatchObject({ accepted: false, status: "off-path", path: "off-path" });
    expect(snapshot.stages?.find(stage => stage.id === "repair")).toMatchObject({ accepted: false, status: "running", path: "off-path", entry: "supervisor", visits: 1, maxVisits: 3 });
    run.openAttempt = {};
    expect(snapshotOf(run, observedAt).stages?.find(stage => stage.id === "fix")?.accepted).toBe(true);
  });

  it("leaves malformed newer traversal unknown instead of filtering away missing visits", async () => {
    const run = await state();
    run.path = [1, 99]; run.visits = [visit(1, "fix", 1, "start")];
    const snapshot = snapshotOf(run, observedAt);
    expect(snapshot.topology?.path).toBeUndefined();
    expect(snapshot.stages?.every(stage => stage.path === "unknown" && stage.accepted === null)).toBe(true);
    expect(snapshot.sources.find(source => source.id === "traversal")?.status).toBe("unavailable");
  });
});

describe("hub/frame composition", () => {
  it("retains each source timestamp and marks cached controller values stale on an observation failure", async () => {
    const run = await state(); const owned = snapshotOf(run, observedAt); const item = submission(); item.runId = run.runId;
    const merged = withHubSnapshot(owned, item, hub(item), hubAt, "owning runtime unavailable");
    expect(merged.observedAt).toBe(hubAt);
    expect(merged.sources.find(source => source.id === "controller")).toMatchObject({ status: "stale", observedAt, detail: "owning runtime unavailable", revision: String(run.stateRevision) });
    expect(merged.sources.find(source => source.id === "live-output")).toMatchObject({ status: "unavailable", observedAt: null });
    expect(merged.sources.find(source => source.id === "hub")).toMatchObject({ status: "available", observedAt: hubAt });
    expect(merged.hub).toMatchObject({ occupied: 2, limit: 3, queued: 1, state: "queued" });
    expect(owned.sources.find(source => source.id === "controller")?.status).toBe("available");
  });

  it("does not fabricate graph execution or usage for a never-launched queued submission", () => {
    const item = submission();
    const snapshot = withHubSnapshot(undefined, item, hub(item), hubAt);
    expect(snapshot.run).toMatchObject({ id: "run-1", status: "not-created", submissionId: "submission-1" });
    expect(snapshot.sources.find(source => source.id === "controller")).toMatchObject({ status: "unavailable", observedAt: null });
    expect(snapshot.jobs).toBeUndefined();
    expect(snapshot.topology).toBeUndefined();
    expect(snapshot.usage).toBeUndefined();
  });

  it("calls a previously-launched run unknown when observations are missing", () => {
    const item = submission(); item.generation = 1; item.state = "running";
    expect(withHubSnapshot(undefined, item, hub(item), hubAt, "observation unavailable").run.status).toBe("unknown");
  });

  const launch = (mode: "initial" | "resume") => ({ id: "l-1", generation: 1, mode, phase: "granted" as const, reservedAt: hubAt, automatic: false });

  it("says a just-launched run is starting, not unknown, before its first state save", async () => {
    const item = submission(); item.generation = 1; item.state = "running"; item.launch = launch("initial");
    const enoent = "Command failed: node main.js __hub-observe /hub/runs/run-1\nError: ENOENT: no such file or directory, open '/hub/runs/run-1/state.json'\n    at async open (node:internal/fs/promises:639:25)";
    const snapshot = withHubSnapshot(undefined, item, hub(item), hubAt, enoent);
    expect(snapshot.run.status).toBe("starting");
    expect(snapshot.sources.find(source => source.id === "controller")).toMatchObject({ status: "unavailable", detail: "starting: run state not written yet" });
    const report = await renderPanels(projectPanels(snapshot, { kinds: ["overview"] }), { format: "text", width: 120, noColor: true });
    expect(report.output).toContain("Status: starting");
    expect(report.output).toContain("starting: run state not written yet");
    expect(report.output).not.toContain("ENOENT");
    // For another failure during a launch, the honest answer stays unknown.
    expect(withHubSnapshot(undefined, item, hub(item), hubAt, "owning runtime timed out").run.status).toBe("unknown");
    // With no launch active nothing runs: the hub's state is the status, and the graph is the captured task's.
    item.state = "blocked"; delete item.launch;
    expect(withHubSnapshot(undefined, item, hub(item), hubAt, enoent, { graph: "hello" }).run).toMatchObject({ status: "blocked", graph: "hello" });
  });

  it("never says running with nothing running: a killed controller's record yields to the hub's state", async () => {
    const run = await state(); run.status = "running"; delete run.blocker; delete run.stopReason;
    const owned = snapshotOf(run, observedAt);
    const item = submission(); item.runId = run.runId; item.generation = 2;
    for (const hubState of ["waiting", "paused", "blocked", "queued"] as const) {
      item.state = hubState;
      if (hubState === "blocked") item.blocker = "automatic retry stopped: the same failure repeated 3 times without accepted progress; last cause: controller-crash";
      else delete item.blocker;
      const merged = withHubSnapshot(owned, item, hub(item), hubAt);
      expect(merged.run.status).toBe(hubState);
      expect(merged.run.blocker).toBe(item.blocker ?? null);
      const report = await renderPanels(projectPanels(merged, { kinds: ["overview"] }), { format: "text", width: 160, noColor: true });
      expect(report.output).toContain(`Status: ${hubState}`);
      expect(report.output).not.toContain("Status: running");
    }
  });

  it("prefers the hub's state while a launch is active over the controller's record from before it", async () => {
    const run = await state(); run.status = "stopped"; run.blocker = "the earlier stop";
    const owned = snapshotOf(run, observedAt);
    const item = submission(); item.runId = run.runId; item.generation = 2; item.state = "running"; item.launch = launch("resume");
    const merged = withHubSnapshot(owned, item, hub(item), hubAt);
    expect(merged.run).toMatchObject({ status: "running", blocker: null });
    expect(merged.sources.find(source => source.id === "controller")?.detail).toContain("last recorded stopped; the hub's launch is running");
    // Once the launch is over, the hub's state is the status, and the run's blocker is shown again.
    item.state = "blocked"; delete item.launch;
    const idle = withHubSnapshot(owned, item, hub(item), hubAt);
    expect(idle.run).toMatchObject({ status: "blocked", blocker: "the earlier stop" });
    expect(idle.sources.find(source => source.id === "controller")?.detail).toContain("last recorded stopped; no launch is active; the hub's submission is blocked");
    // A running controller needs no reconciliation.
    run.status = "running"; item.state = "running"; item.launch = launch("resume");
    expect(withHubSnapshot(snapshotOf(run, observedAt), item, hub(item), hubAt).sources.find(source => source.id === "controller")?.detail ?? "").not.toContain("last recorded");
  });

  it("shows a skipped run (a success with a plugin-defined outcome) distinctly: hub list, search, inspect and the observation", async () => {
    const run = await state(); run.status = "succeeded"; run.stopReason = "complete";
    run.blocker = "skipped (nothing delivered): pull request #37 (merged, closing keyword) already closes acme/app#40";
    run.outcome = { label: "skipped", summary: run.blocker };
    // The observation the hub keeps carries it; a plain success carries none.
    const observation = managedObservation(run);
    expect(observation).toMatchObject({ status: "succeeded", continuation: { kind: "complete" }, outcome: { label: "skipped", summary: run.blocker } });
    expect(observation.blocker).toBeUndefined();
    const plain = await state(); plain.status = "succeeded"; plain.stopReason = "complete";
    expect(managedObservation(plain).outcome).toBeUndefined();
    const item = submission(); item.state = "succeeded"; item.generation = 1; item.observation = observation;
    // hub list and its search: the state reads succeeded (skipped), with the result.
    const list = formatHubList(hub(item));
    expect(list).toContain("succeeded (skipped)");
    expect(list).toContain("result: skipped (nothing delivered): pull request #37");
    expect(formatHubSearch({ ...hub(item), summaries: { [item.id]: { digest: "d", firstLine: "Fix acme/app#40." } } })).toMatch(/succeeded \(skipped\).*result: skipped \(nothing delivered\)/);
    expect(formatHubList(hub({ ...item, observation: managedObservation(plain) }))).not.toContain("(skipped)");
    // An archived entry keeps it.
    const archived = { archived: true as const, id: "s-2", runId: "run-2", repoPath: "/repo", taskPath: "/task.yaml", requestDigest: "r", acceptedAt: observedAt, settledAt: hubAt, archivedAt: hubAt, state: "succeeded" as const, outcome: observation.outcome! };
    expect(formatHubSearch({ ...hub(item), submissions: [], archived: [archived] })).toMatch(/succeeded \(skipped\) \(archived\).*result: skipped/);
    // hub inspect: the overview's status and result, from the run and from the hub's record alike.
    for (const snapshot of [withHubSnapshot(snapshotOf(run, observedAt), item, hub(item), hubAt), withHubSnapshot(undefined, item, hub(item), hubAt, "owning runtime timed out")]) {
      expect(snapshot.run.outcome).toEqual({ label: "skipped", summary: run.blocker });
      const report = await renderPanels(projectPanels(snapshot, { kinds: ["overview"] }), { format: "text", width: 200, noColor: true });
      expect(report.output).toContain("Status: succeeded (skipped)");
      expect(report.output).toContain("Result: skipped (nothing delivered)");
    }
    expect(snapshotOf(plain, observedAt).run.outcome).toBeUndefined();
  });

  it("marks a long block and a block that repeats its blocker in hub list, from the hub's block marks", async () => {
    const item = submission(); item.state = "blocked"; item.blocker = "question q1";
    const since = new Date(Date.now() - 3 * 3_600_000).toISOString();
    const plain = formatHubList(hub(item));
    expect(plain).not.toContain("blocked again");
    expect(plain).not.toContain("blocked for");
    const marked = formatHubList({ ...hub(item), blocks: { [item.id]: { since, occurrences: 2, repeated: true, longBlocked: true } } });
    expect(marked).toContain("[blocked for 3h 00m]  [blocked again on the same blocker (2nd time)]");
    expect(formatHubList({ ...hub(item), blocks: { [item.id]: { since, occurrences: 1 } } })).not.toContain("[blocked");
  });

  it("marks a possible defect in hub list and hub inspect, not a stop that names a decision or an authority need (core §8.1)", async () => {
    const run = await state(); run.status = "stopped"; run.stopReason = "gave-up"; run.blocker = "the RED check cannot run";
    run.stopClass = { by: "supervisor", retryable: false, reason: "gave-up" };
    const item = submission(); item.state = "blocked"; item.generation = 1; item.observation = managedObservation(run); item.blocker = "the RED check cannot run";
    expect(item.observation.continuation).toMatchObject({ cause: "possible-defect" });
    expect(formatHubList(hub(item))).toContain("[possible defect]");
    const report = await renderPanels(projectPanels(withHubSnapshot(snapshotOf(run, observedAt), item, hub(item), hubAt), { kinds: ["overview"] }), { format: "text", width: 200, noColor: true });
    expect(report.output).toContain("possible defect: ");
    // A declared need is a resource only the operator controls: no mark.
    run.stopClass = { by: "supervisor", retryable: false, reason: "gave-up", needs: "authority" };
    const needing = { ...item, observation: managedObservation(run) };
    expect(needing.observation.continuation).toMatchObject({ cause: "authority" });
    expect(formatHubList(hub(needing))).not.toContain("possible defect");
  });

  it("shows a launch whose run is final while its processes still exit as exiting, with when the run ended, everywhere at once", async () => {
    const run = await state(); run.status = "stopped";
    const owned = snapshotOf(run, observedAt);
    const item = submission(); item.runId = run.runId; item.generation = 1; item.state = "exiting";
    item.launch = { ...launch("initial"), runEndedAt: "2026-11-20T12:00:05.000Z" };
    item.observation = { protocolVersion: 1, observedAt: hubAt, stateRevision: 3, progressRevision: 1, status: "stopped" };
    const note = "run stopped at 2026-11-20T12:00:05.000Z; launch still exiting";
    expect(formatHubList(hub(item))).toContain(`submission-1  exiting     ${item.runId}  ${note}`);
    expect(formatHubSearch(hub(item))).toContain(`exiting  `);
    expect(formatHubSearch(hub(item))).toContain(note);
    const status = formatHubStatus({ ...hub(item), counts: { exiting: 1 } }, "/sock");
    expect(status).toContain("Submissions: 1 (exiting 1)");
    expect(status).toContain(`Exiting: ${item.id} ${item.runId}: ${note}`);
    // hub inspect's overview: the run's own final status, the hub's state, and the line.
    const merged = withHubSnapshot(owned, item, hub(item), hubAt);
    expect(merged.run.status).toBe("stopped");
    expect(merged.hub).toMatchObject({ state: "exiting", exiting: note });
    const report = await renderPanels(projectPanels(merged, { kinds: ["overview"] }), { format: "text", width: 200, noColor: true });
    expect(report.output).toContain("Status: stopped");
    expect(report.output).toContain("state: exiting");
    expect(report.output).toContain(`Exiting: ${note}`);
    // A running launch carries no such line; --state takes exiting apart from running.
    const running = { ...item, state: "running" as const, launch: launch("initial") };
    expect(formatHubList(hub(running))).not.toContain("launch still exiting");
    expect(withHubSnapshot(owned, running, hub(running), hubAt).hub?.exiting).toBeUndefined();
    expect(listFilter({ state: ["running", "exiting"] }, Date.now()).states).toEqual(["running", "exiting"]);
  });
});
