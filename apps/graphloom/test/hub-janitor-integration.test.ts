// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The hub-janitor graph against the REAL hub-maintenance executors: the plugin's `advance` decides, each job it
 * dispatches runs in the real executor, and the executors talk to `fakeHubModel` (a hub that keeps state and
 * answers as the real one does) and a fake `docker`. The plugin and the executors therefore agree on every field
 * (inputs, payloads, outcomes), which neither package's own tests can show.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EvidenceRecord, ValidationResult } from "@graphloom/sdk";
import { executors } from "@graphloom/executor-hub-maintenance/executors";
import { fakeArchiveEntry, fakeHubModel, fakeSubmission, startFakeHub, writeFakeDocker, type FakeHubData, type FakeHubModelOptions } from "@graphloom/executor-hub-maintenance/testing";
import { createScope, exampleBundle } from "@graphloom/testkit";

const scope = createScope();
afterEach(async () => { vi.unstubAllEnvs(); await scope.dispose(); });

const dist = (file: string): string => path.join(exampleBundle("hub-janitor"), "dist", file);
interface Job { stageId: string; effect?: string; executor: { id: string }; input: unknown }
interface Decision { action: { type: string; job?: Job; validate?: { stageId: string; requirementIds: string[] }; stop?: { reason: string } }; reason?: string; summary?: string }
const { advanceJanitor, createGraph } = (await import(dist("graph.js"))) as { advanceJanitor: (view: unknown) => Decision; createGraph: () => { describe(config: unknown): { defaultValidators: unknown; defaultBudgets: { jobs: number } } } };
const { validatorById } = (await import(dist("validators.js"))) as { validatorById: (id: string) => { evaluate(input: unknown): ValidationResult } | undefined };
const { loadInspected } = (await import(dist("run-data.js"))) as { loadInspected: (evidence: EvidenceRecord[], config: unknown) => { ok: boolean; value: { plan: { archive: { id: string }[]; purge: { id: string }[]; dockerRemove: string[]; notes: string[] } } } };
const { MAX_RECORD_BYTES, SAFE_RUN_ID, SAFE_RUN_ID_SOURCE } = (await import(dist("constants.js"))) as { MAX_RECORD_BYTES: number; SAFE_RUN_ID: RegExp; SAFE_RUN_ID_SOURCE: string };

const DAY = 86_400_000;
const REQUIREMENTS = ["observations-complete", "plan-recorded", "apply-matches-plan", "report"];

interface Container { id: string; run: string; state: string; createdAt: string; name?: string }
interface World { data: FakeHubData; containers: Container[]; /** How the hub answers a purge (and its dry run): refusals by submission id. */ hubOptions?: FakeHubModelOptions }

const ago = (days: number, hours = 0): string => new Date(Date.now() - days * DAY - hours * 3_600_000).toISOString();
const dockerTime = (days: number, hours = 0): string => { const t = ago(days, hours); return `${t.slice(0, 10)} ${t.slice(11, 19)} +0000 UTC`; };
const hexId = (i: number): string => i.toString(16).padStart(64, "a");
const submissionId = (i: number): string => `s-${String(i).padStart(8, "0")}-1111-2222-3333-444455556666`;

/** A hub with old and young runs of every kind the janitor sorts, archived entries, and containers of each sort. */
function smallWorld(): World {
  const S = fakeSubmission, A = fakeArchiveEntry;
  const data: FakeHubData = {
    submissions: [
      S({ id: "s-succ-old", state: "succeeded", updatedAt: ago(20), acceptedAt: ago(21) }),
      S({ id: "s-succ-young", state: "succeeded", updatedAt: ago(5), acceptedAt: ago(6) }),
      S({ id: "s-fail-old", state: "failed", updatedAt: ago(40), acceptedAt: ago(41) }),
      S({ id: "s-fail-young", state: "failed", updatedAt: ago(20), acceptedAt: ago(21) }),
      S({ id: "s-reh", state: "succeeded", updatedAt: ago(2), acceptedAt: ago(2, 1), input: { repoPath: "/r", taskPath: "/t", rehearsal: { scenario: "happy" } } }),
      S({ id: "s-jan-old", state: "succeeded", updatedAt: ago(10), acceptedAt: ago(10, 1) }),
      S({ id: "s-jan-young", state: "succeeded", updatedAt: ago(3), acceptedAt: ago(3, 1) }),
      S({ id: "s-jan-failed", state: "failed", updatedAt: ago(10), acceptedAt: ago(10, 1) }),
      S({ id: "s-running", state: "running", updatedAt: ago(30), acceptedAt: ago(31) }),
      S({ id: "s-undrained", state: "succeeded", updatedAt: ago(30), acceptedAt: ago(31), launch: { pid: 1 } }),
      S({ id: "s-self", runId: "run-self", state: "running", updatedAt: ago(0), acceptedAt: ago(0) }),
    ],
    archive: [
      A({ id: "a-old", state: "succeeded", archivedAt: ago(100), acceptedAt: ago(120) }),
      A({ id: "a-young", state: "failed", archivedAt: ago(50), acceptedAt: ago(80) }),
      A({ id: "a-purged", state: "succeeded", archivedAt: ago(100), acceptedAt: ago(130), purgedAt: ago(5) }),
      // The oldest candidate, and one the hub refuses: a rehearsal's worktree is dirty.
      A({ id: "a-dirty", state: "succeeded", archivedAt: ago(130), acceptedAt: ago(150) }),
    ],
    summaries: {
      "s-jan-old": { graph: "hub-janitor" }, "s-jan-young": { graph: "hub-janitor" }, "s-jan-failed": { graph: "hub-janitor" },
      "s-succ-old": { graph: "issue-fix" }, "s-self": { graph: "hub-janitor" },
    },
  };
  const containers: Container[] = [
    { id: "c1aaaa", run: "run-s-succ-old", state: "exited", createdAt: dockerTime(3) },
    { id: "c2bbbb", run: "run-s-running", state: "exited", createdAt: dockerTime(3) },
    { id: "c3cccc", run: "run-unknown", state: "exited", createdAt: dockerTime(3) },
    { id: "c4dddd", run: "run-a-old", state: "dead", createdAt: dockerTime(3) },
    { id: "c5eeee", run: "run-s-succ-young", state: "exited", createdAt: dockerTime(0, 2) },
    { id: "c6ffff", run: "run-s-undrained", state: "exited", createdAt: dockerTime(3) },
    { id: "c7aaaa", run: "run-s-fail-young", state: "running", createdAt: dockerTime(3) },
    // The run was purged: the hub's inventories no longer list it, but its detail route answers 410 and docker-remove accepts it.
    { id: "c8gggg", run: "run-a-purged", state: "exited", createdAt: dockerTime(3) },
  ];
  return { data, containers, hubOptions: { purgeRefusals: { "a-dirty": "cannot delete run run-a-dirty: its worktree has uncommitted changes (GREETING.txt); pass force to discard them" } } };
}

interface Outcome {
  world: World;
  jobs: Job[];
  evidence: EvidenceRecord[];
  last: Decision;
  validated: string[];
  /** Every `docker` invocation. */
  dockerCalls: string[];
  config: unknown;
  hubRequests: number;
  records: Record<string, any>;
}

async function runJanitor(world: World, config: Record<string, unknown>): Promise<Outcome> {
  const model = fakeHubModel(world.data, world.hubOptions);
  const hub = await startFakeHub((req) => (req.url.startsWith("/v1/health") ? { body: { hubId: "fake", maxConcurrentRuns: 2, occupiedSlots: 1, counts: { succeeded: world.data.submissions.length } } } : model(req)));
  const dir = world.containers.length >= 0 ? await scope.tempDir("gl-janitor-docker-") : "";
  const rows = world.containers.map((c) => JSON.stringify({ ID: c.id, Names: c.name ?? `gl-${c.id}`, Labels: `graphloom.run=${c.run},graphloom.op=op1`, CreatedAt: c.createdAt, State: c.state, Status: c.state }));
  const docker = await writeFakeDocker([
    `d='${dir}'`,
    'cmd="$1"; shift',
    'for last in "$@"; do :; done',
    'case "$cmd" in',
    `  info) echo '{"ServerVersion":"27.0","Containers":${world.containers.length},"SecurityOptions":[]}' ;;`,
    '  ps) cat "$d/ps.txt" ;;',
    '  inspect) [ -f "$d/c/$last" ] && [ ! -f "$d/gone-$last" ] && cat "$d/c/$last" || { echo "Error: No such container: $last" >&2; exit 1; } ;;',
    '  rm) [ -f "$d/c/$last" ] && [ ! -f "$d/gone-$last" ] || { echo "Error response from daemon: No such container: $last" >&2; exit 1; }; : > "$d/gone-$last"; echo "$last" ;;',
    '  *) echo "fake docker: unsupported $cmd" >&2; exit 2 ;;',
    "esac",
  ].join("\n"));
  try {
    await writeFile(path.join(dir, "ps.txt"), rows.length === 0 ? "" : `${rows.join("\n")}\n`);
    await mkdir(path.join(dir, "c"));
    for (const c of world.containers) {
      await writeFile(path.join(dir, "c", c.id), JSON.stringify([{ Id: c.id, Name: `/${c.name ?? `gl-${c.id}`}`, State: { Status: c.state, Running: c.state === "running" }, Config: { Labels: { "graphloom.run": c.run, "graphloom.op": "op1" } } }]));
    }
    vi.stubEnv("PATH", `${docker.dir}:${process.env["PATH"] ?? ""}`);
    vi.stubEnv("GRAPHLOOM_HUB_SOCKET", hub.socket);
    vi.stubEnv("GRAPHLOOM_HUB_STATE", dir);

    const evidence: EvidenceRecord[] = [];
    const receipts: unknown[] = [];
    const jobs: Job[] = [];
    const validated: string[] = [];
    const defaultValidators = createGraph().describe(config).defaultValidators;
    const view = () => ({
      runId: "run-self", task: { request: "Hub housekeeping" }, current: { stageId: "housekeeping", attempt: 1 }, receipts, evidence, outstanding: [],
      budgets: { agentInvocations: 2, jobs: 256 - jobs.length, decisions: 512, corrections: 8 }, validatorBindings: defaultValidators, generation: 1, stateRevision: 1,
      activeVersion: "hub-janitor@0.2.0", config,
      executors: executors.map((e) => ({ id: e.id, version: e.version, effectGranted: true, inputShape: e.inputShape })),
    });
    let last!: Decision;
    for (let step = 0; step < 200; step += 1) {
      last = advanceJanitor(view());
      const action = last.action;
      if (action.type === "dispatch") {
        const job = action.job!;
        jobs.push(job);
        const executor = executors.find((e) => e.id === job.executor.id);
        if (executor === undefined) throw new Error(`the plugin dispatched ${job.executor.id}, which the executor package does not have`);
        const result = await (executor as { execute(input: unknown, ctx: unknown): Promise<{ status: string; summary?: string; evidence: { kind: string; payload: Record<string, unknown> }[] }> }).execute(job.input, { runId: "run-self", operationId: `op-${jobs.length}`, generation: 1, worktreePath: "/nonexistent", artifactDir: "/nonexistent" });
        const producer = { operationId: `op-${jobs.length}`, stageId: job.stageId, executorId: job.executor.id, kind: "command", purpose: "diagnostic" };
        if (result.status !== "ok") {
          evidence.push({ ref: `f${jobs.length}`, kind: "other", generation: 1, payload: { executorFailure: { operationId: `op-${jobs.length}`, stageId: job.stageId, attempt: 1, status: "failed", summary: result.summary }, producer } } as EvidenceRecord);
          continue;
        }
        for (const item of result.evidence) evidence.push({ ref: `e${evidence.length}`, kind: item.kind, generation: 1, payload: { ...item.payload, producer } } as EvidenceRecord);
        continue;
      }
      if (action.type === "validate") {
        const stage = action.validate!;
        for (const requirementId of stage.requirementIds) {
          validated.push(requirementId);
          receipts.push({ id: `r${receipts.length}`, stageId: stage.stageId, requirementId, validatorBinding: {}, candidateFingerprint: "fp", evidenceRefs: [], valid: true });
        }
        continue;
      }
      break;
    }
    const records: Record<string, any> = {};
    for (const e of evidence) {
      const p = (e.payload as Record<string, any>)["hubMaintenance"];
      if (p?.operation === "record") records[p.label] = p.data;
    }
    const dockerCalls = (await readFile(docker.calls, "utf8").catch(() => "")).split("\n").filter((l) => l !== "");
    return { world, jobs, evidence, last, validated, dockerCalls, config, hubRequests: hub.requests.length, records };
  } finally {
    await hub.close();
    await docker.close();
  }
}

const REPORT_ONLY = { name: "hub-janitor", apply: false };
const APPLYING = { name: "hub-janitor", apply: true };
const snapshot = (data: FakeHubData): string => JSON.stringify(data);
const evaluate = (id: string, o: Outcome): ValidationResult => validatorById(id)!.evaluate({ requirementId: id, statement: "s", evidence: o.evidence, config: o.config });
const rmCalls = (o: Outcome): string[] => o.dockerCalls.filter((l) => l.startsWith("rm")).map((l) => l.split(" ").at(-1)!);

describe("the hub-janitor graph with the real hub-maintenance executors", () => {
  it("report-only: plans, writes nothing, calls no docker rm, leaves the hub unchanged, and every validator passes", async () => {
    const world = smallWorld();
    const before = snapshot(world.data);
    const o = await runJanitor(world, REPORT_ONLY);
    expect(o.last.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(o.validated).toEqual(REQUIREMENTS);
    expect(o.jobs.filter((j) => j.effect === "write")).toEqual([]);
    expect(o.dockerCalls.filter((l) => l.startsWith("rm"))).toEqual([]);
    expect(snapshot(world.data)).toBe(before);
    for (const id of REQUIREMENTS) expect(evaluate(id, o), id).toMatchObject({ status: "passed" });
    expect(o.records["report"].headline).toBe("report-only: would archive 4, purge 1 and remove 3 container(s); 1 purge(s) blocked by the hub; no findings");
    expect(o.records["report"].wouldDo).toEqual({ archive: ["s-fail-old", "s-succ-old", "s-jan-old", "s-reh"], purge: ["a-old"], dockerRemove: ["c1aaaa", "c4dddd", "c8gggg"] });
    // The hub's own dry run refused the oldest candidate: it is reported, with the hub's reason (and the hub's advice to force replaced), never planned.
    expect(o.records["report"].purgeBlocked.items).toEqual([{ id: "a-dirty", reason: "cannot delete run run-a-dirty: its worktree has uncommitted changes (GREETING.txt); the janitor never forces" }]);
    // The container notes count the runs by what the hub's lookup said.
    expect(o.records["plan"].notes).toContain("container runs by hub lookup: 1 live-terminal-drained, 1 archived, 1 purged, 1 live-terminal-undrained, 1 live-nonterminal, 1 unknown");
  });

  it("apply: archives exactly the old eligible runs, purges only eligible archived entries, removes only eligible containers", async () => {
    const world = smallWorld();
    const o = await runJanitor(world, APPLYING);
    expect(o.last.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(o.validated).toEqual(REQUIREMENTS);
    for (const id of REQUIREMENTS) expect(evaluate(id, o), id).toMatchObject({ status: "passed" });

    const plan = loadInspected(o.evidence, o.config).value.plan;
    // Old enough for their rule, terminal and drained: a failed run waits 30 days (the janitor's own failed run too: s-jan-failed is 10 days old), the janitor's own succeeded run 7, a rehearsal 1.
    expect(plan.archive.map((i) => i.id).sort()).toEqual(["s-fail-old", "s-jan-old", "s-reh", "s-succ-old"]);
    expect(plan.purge.map((i) => i.id)).toEqual(["a-old"]);
    expect(plan.dockerRemove).toEqual(["c1aaaa", "c4dddd", "c8gggg"]);

    // The hub: the archived runs left the queue and are in the archive; the young, running, undrained and the janitor's own stayed.
    expect(world.data.submissions.map((s) => s.id).sort()).toEqual(["s-fail-young", "s-jan-failed", "s-jan-young", "s-running", "s-self", "s-succ-young", "s-undrained"]);
    expect(world.data.archive.filter((a) => a.purgedAt !== undefined && a.id !== "a-purged").map((a) => a.id)).toEqual(["a-old"]);
    expect(world.data.archive.find((a) => a.id === "a-young")!.purgedAt).toBeUndefined();
    expect(world.data.archive.map((a) => a.id)).toEqual(expect.arrayContaining(["s-fail-old", "s-succ-old", "s-jan-old", "s-reh"]));
    // The refused candidate was never sent to the purge executor, and stays archived and unpurged.
    expect(world.data.archive.find((a) => a.id === "a-dirty")!.purgedAt).toBeUndefined();
    // Docker: only the three eligible containers were removed (live and drained, archived, and purged runs).
    expect(rmCalls(o)).toEqual(["c1aaaa", "c4dddd", "c8gggg"]);
    expect(o.records["report"].result).toMatchObject({ archived: expect.arrayContaining(["s-succ-old"]), purged: ["a-old"], removed: ["c1aaaa", "c4dddd", "c8gggg"], unknown: [], refused: [], failed: [] });
  });

  it("a hub with nothing old and Docker down plans nothing and still completes", async () => {
    const world: World = { data: { submissions: [fakeSubmission({ id: "s-new", state: "succeeded", updatedAt: ago(1), acceptedAt: ago(1) })], archive: [] }, containers: [] };
    const o = await runJanitor(world, APPLYING);
    expect(o.last.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(o.jobs.filter((j) => j.effect === "write")).toEqual([]);
    expect(o.dockerCalls.filter((l) => l.startsWith("rm"))).toEqual([]);
    expect(world.data.submissions).toHaveLength(1);
  });

  it("carries a full plan (50 archives, 20 purges, 50 removals, real-length ids) through the real record executor, with every validator passing", async () => {
    const live = Array.from({ length: 60 }, (_, i) => fakeSubmission({ id: submissionId(i), state: "succeeded", updatedAt: ago(20 + i), acceptedAt: ago(21 + i) }));
    const archived = Array.from({ length: 30 }, (_, i) => fakeArchiveEntry({ id: submissionId(100 + i), state: "succeeded", archivedAt: ago(100 + i), acceptedAt: ago(130 + i) }));
    // Containers of runs the hub keeps live (terminal, drained) and of archived ones: full 64-character ids.
    const containers: Container[] = Array.from({ length: 60 }, (_, i) => ({ id: hexId(i), run: `run-${submissionId(i)}`, state: "exited", createdAt: dockerTime(3 + i % 5), name: `gl-run-${i}` }));
    const world: World = { data: { submissions: live, archive: archived }, containers };
    const o = await runJanitor(world, REPORT_ONLY);
    expect(o.last.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const plan = loadInspected(o.evidence, o.config).value.plan;
    expect([plan.archive.length, plan.purge.length, plan.dockerRemove.length]).toEqual([50, 20, 50]);
    const recordedPlan = o.records["plan"];
    // Measured: 11,220 bytes of the plugin's 11,500 (the record executor takes 12,000); a longer plan goes on in further records.
    expect(recordedPlan.parts).toBeUndefined();
    expect(Buffer.byteLength(JSON.stringify(recordedPlan))).toBeLessThanOrEqual(MAX_RECORD_BYTES);
    expect(Buffer.byteLength(JSON.stringify(o.records["report"]))).toBeLessThanOrEqual(MAX_RECORD_BYTES);
    for (const id of REQUIREMENTS) expect(evaluate(id, o), id).toMatchObject({ status: "passed" });
    // Nothing the record carried was cut. The executor lists at most the per-run cap of archives, so that inventory says
    // more remains (a finding); the purge inventory is asked for 60 (3 x the cap) and lists all 30, the container list has no limit.
    expect(recordedPlan.notes).toEqual([
      "archive cap reached: 50 planned, 10 more candidate(s) wait for a later run",
      "container runs by hub lookup: 60 live-terminal-drained",
      "purge cap reached: 20 planned, 10 more candidate(s) wait for a later run",
      "removal cap reached: 50 planned, 10 more container(s) wait for a later run",
    ]);
    expect(recordedPlan.findings.map((f: { code: string }) => f.code)).toEqual(["more-remains"]);
    // The first 20 purge candidates are all purgeable, so one preview call is enough; 60 container runs looked up in two calls.
    expect(o.jobs.filter((j) => j.executor.id.endsWith("/hub-purge-preview")).map((j) => (j.input as { ids: string[] }).ids.length)).toEqual([20]);
    expect(o.jobs.filter((j) => j.executor.id.endsWith("/run-lookup")).map((j) => (j.input as { runIds: string[] }).runIds.length)).toEqual([50, 10]);
    expect(o.records["report"].cut).toBeUndefined();
  });

  it("clears a backlog of 500 due runs in one run, within the declared job budget, though one inventory call lists about 75", async () => {
    const live = Array.from({ length: 500 }, (_, i) => fakeSubmission({ id: submissionId(i), state: i % 5 === 0 ? "canceled" : "succeeded", updatedAt: ago(20, i), acceptedAt: ago(21, i) }));
    const world: World = { data: { submissions: [...live, fakeSubmission({ id: "s-running", state: "running", updatedAt: ago(30), acceptedAt: ago(31) })], archive: [] }, containers: [] };
    const profile = { ...APPLYING, history: { maxArchivesPerRun: 500 } };
    const o = await runJanitor(world, profile);
    expect(o.last.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    for (const id of REQUIREMENTS) expect(evaluate(id, o), id).toMatchObject({ status: "passed" });
    expect(world.data.submissions.map((s) => s.id)).toEqual(["s-running"]);
    expect(world.data.archive).toHaveLength(500);
    expect(o.jobs.filter((j) => j.executor.id.endsWith("/hub-archive")).map((j) => (j.input as { items: unknown[] }).items.length)).toEqual(Array(10).fill(50));
    expect(o.jobs.length).toBeLessThan(60);
    expect(createGraph().describe(profile).defaultBudgets.jobs).toBeGreaterThan(2 * o.jobs.length);
    expect(o.records["report"].headline).toMatch(/^applied: archived 500, /);
  }, 120_000);

  it("over the high-water mark, archives the oldest succeeded runs before their age until the hub is back at it, none younger than a day", async () => {
    // Two an hour: the newest 48 are a day old or younger. None is past its 14 days.
    const live = Array.from({ length: 200 }, (_, i) => fakeSubmission({ id: submissionId(i), state: "succeeded", updatedAt: ago(0, (i + 1) / 2), acceptedAt: ago(1, (i + 1) / 2) }));
    const failed = fakeSubmission({ id: "s-failed", state: "failed", updatedAt: ago(20), acceptedAt: ago(21) });
    const world: World = { data: { submissions: [...live, failed], archive: [] }, containers: [] };
    const o = await runJanitor(world, { ...APPLYING, history: { maxArchivesPerRun: 500, highWaterSubmissions: 120 } });
    for (const id of REQUIREMENTS) expect(evaluate(id, o), id).toMatchObject({ status: "passed" });
    expect(world.data.submissions.map((s) => s.id)).toEqual([...live.slice(0, 119).map((s) => s.id), "s-failed"]);
    expect(o.records["report"].headline).toMatch(/^applied: archived 81 \(81 early\), /);
    expect(o.records["report"].findings.map((f: { code: string }) => f.code)).toEqual(["over-high-water"]);
    // However low the mark, the runs of the last day stay.
    await runJanitor(world, { ...APPLYING, history: { maxArchivesPerRun: 500, highWaterSubmissions: 1 } });
    expect(world.data.submissions.map((s) => s.id)).toEqual([...live.slice(0, 47).map((s) => s.id), "s-failed"]);
  }, 120_000);

  it("a refused purge never takes a slot: with one purge per run, the oldest candidate the hub refuses is skipped, run after run", async () => {
    const archived = [
      fakeArchiveEntry({ id: "a-dirty", state: "succeeded", archivedAt: ago(130), acceptedAt: ago(150) }),
      fakeArchiveEntry({ id: "a-next-1", state: "succeeded", archivedAt: ago(120), acceptedAt: ago(150) }),
      fakeArchiveEntry({ id: "a-next-2", state: "succeeded", archivedAt: ago(110), acceptedAt: ago(150) }),
    ];
    const world: World = { data: { submissions: [], archive: archived }, containers: [], hubOptions: { purgeRefusals: { "a-dirty": "cannot delete run run-a-dirty: its worktree has uncommitted changes (GREETING.txt); pass force to discard them" } } };
    const profile = { ...APPLYING, history: { maxPurgesPerRun: 1 } };
    const first = await runJanitor(world, profile);
    expect(loadInspected(first.evidence, first.config).value.plan.purge.map((i) => i.id)).toEqual(["a-next-1"]);
    expect(first.records["report"].result.purged).toEqual(["a-next-1"]);
    const second = await runJanitor(world, profile);
    expect(second.records["report"].result.purged).toEqual(["a-next-2"]);
    expect(world.data.archive.find((a) => a.id === "a-dirty")!.purgedAt).toBeUndefined();
    // Every run reports it: the refused candidate is blocked, with the hub's reason, and the janitor never forced.
    expect(second.records["report"].purgeBlocked.items.map((i: { id: string }) => i.id)).toEqual(["a-dirty"]);
    expect(second.jobs.filter((j) => j.effect === "write").every((j) => !JSON.stringify(j.input).includes("force"))).toBe(true);
  });

  it("pages past 100 refused rehearsals in front of clean entries through the real executors (the inventory itself is cut to 16 KiB), and purges the first clean one", async () => {
    const dirty = Array.from({ length: 100 }, (_, i) => fakeArchiveEntry({ id: submissionId(500 + i), state: "succeeded", archivedAt: ago(300 - i / 100), acceptedAt: ago(310), rehearsal: { scenario: "happy" }, graph: "hello" }));
    const clean = Array.from({ length: 30 }, (_, i) => fakeArchiveEntry({ id: submissionId(700 + i), state: "succeeded", archivedAt: ago(200 - i), acceptedAt: ago(210), graph: "release" }));
    const refusal = "cannot delete run hub-x: its worktree has uncommitted changes (GREETING.txt); pass force to discard them";
    const world: World = { data: { submissions: [], archive: [...dirty, ...clean] }, containers: [], hubOptions: { purgeRefusals: Object.fromEntries(dirty.map((e) => [e.id as string, refusal])) } };
    const profile = { ...APPLYING, history: { maxPurgesPerRun: 1 } };
    const o = await runJanitor(world, profile);
    expect(o.last.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    for (const id of REQUIREMENTS) expect(evaluate(id, o), id).toMatchObject({ status: "passed" });
    // The first page cannot hold all 130 entries (16 KiB), so at least one more page was read, by cursor.
    const pages = o.jobs.filter((j) => j.executor.id.endsWith("/run-inventory") && (j.input as { scope: string }).scope === "archived");
    expect(pages.length).toBeGreaterThanOrEqual(2);
    expect(pages[1]!.input).toHaveProperty("notBefore");
    expect(o.records["report"].result.purged).toEqual([clean[0]!.id]);
    expect(o.records["report"].purgeBlocked.total).toBe(100);
    expect(o.records["report"].purgeBlocked.items.length).toBeLessThanOrEqual(100);
    for (const e of dirty) expect(world.data.archive.find((a) => a.id === e.id)!.purgedAt).toBeUndefined();
    expect(Buffer.byteLength(JSON.stringify(o.records["report"]))).toBeLessThanOrEqual(MAX_RECORD_BYTES);
  });

  it("removes the container of a newly archived run that the hub's list windows would have hidden, and of a purged one", async () => {
    // 150 terminal runs on the hub, so the old two inventories (cut to 16 KiB, about 80 rows) could not list the newest.
    const live = Array.from({ length: 150 }, (_, i) => fakeSubmission({ id: submissionId(i), state: "succeeded", updatedAt: ago(1 + i / 10), acceptedAt: ago(2 + i / 10) }));
    const newest = submissionId(0);
    const containers: Container[] = [{ id: hexId(1), run: `run-${newest}`, state: "exited", createdAt: dockerTime(3) }, { id: hexId(2), run: "run-gone-for-good", state: "exited", createdAt: dockerTime(3) }];
    const world: World = { data: { submissions: live, archive: [fakeArchiveEntry({ id: "s-gone", runId: "run-gone-for-good", state: "succeeded", archivedAt: ago(200), acceptedAt: ago(220), purgedAt: ago(100) })] }, containers };
    const o = await runJanitor(world, APPLYING);
    expect(rmCalls(o)).toEqual([hexId(1), hexId(2)]);
    expect(loadInspected(o.evidence, o.config).value.plan.notes).toContain("container runs by hub lookup: 1 live-terminal-drained, 1 purged");
  });

  it("a stopped container with a label run-lookup's schema refuses does not stall the run: it is counted and never removed", async () => {
    const live = [fakeSubmission({ id: submissionId(1), state: "succeeded", updatedAt: ago(20), acceptedAt: ago(21) })];
    const containers: Container[] = [
      { id: hexId(1), run: `run-${submissionId(1)}`, state: "exited", createdAt: dockerTime(3) },
      { id: hexId(2), run: "my app:v1", state: "exited", createdAt: dockerTime(3) },
      { id: hexId(3), run: "x".repeat(250), state: "exited", createdAt: dockerTime(3) },
    ];
    const world: World = { data: { submissions: live, archive: [] }, containers };
    const o = await runJanitor(world, APPLYING);
    expect(o.last.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    for (const id of REQUIREMENTS) expect(evaluate(id, o), id).toMatchObject({ status: "passed" });
    expect(rmCalls(o)).toEqual([hexId(1)]);
    expect(o.records["plan"].notes).toContain("2 container(s) with a label that is not a valid run id: never removed");
    expect(o.jobs.filter((j) => j.executor.id.endsWith("/run-lookup")).map((j) => (j.input as { runIds: string[] }).runIds)).toEqual([[`run-${submissionId(1)}`]]);
  });

  it("the plugin's inventory limit ceiling is the executor's run-inventory limit maximum, and the inventory takes the notBefore cursor", async () => {
    const inventory = executors.find((e) => e.id.endsWith("/run-inventory"))! as unknown as { inputShape: { schema: { properties: { limit: { maximum: number }; notBefore: { type: string } } } } };
    const { MAX_INVENTORY_LIMIT } = (await import(dist("constants.js"))) as { MAX_INVENTORY_LIMIT: number };
    expect(MAX_INVENTORY_LIMIT).toBe(inventory.inputShape.schema.properties.limit.maximum);
    expect(inventory.inputShape.schema.properties.notBefore.type).toBe("string");
  });

  it("the plugin's run id pattern is the executor schema's (the plugin may not import the executor package)", () => {
    const lookup = executors.find((e) => e.id.endsWith("/run-lookup"))! as unknown as { inputShape: { schema: { properties: { runIds: { items: { pattern: string } } } } } };
    expect(SAFE_RUN_ID_SOURCE).toBe(lookup.inputShape.schema.properties.runIds.items.pattern);
    expect(SAFE_RUN_ID.source).toBe(SAFE_RUN_ID_SOURCE);
  });

  it("purges a backlog in several calls, past the runs the hub refused before, and reports the run files and what is left", async () => {
    const refusal = "cannot delete run r: its worktree has uncommitted changes (notes.txt); pass force to discard them";
    const entry = (i: number, days: number) => fakeArchiveEntry({ id: submissionId(i), state: "succeeded", archivedAt: ago(days, i % 24), acceptedAt: ago(days + 5) });
    const refused = Array.from({ length: 30 }, (_, i) => entry(i, 200));
    const clean = Array.from({ length: 110 }, (_, i) => entry(100 + i, 120));
    const young = Array.from({ length: 10 }, (_, i) => entry(300 + i, 80));
    const archive = [...refused, ...clean, ...young];
    const refusedIds = refused.map((e) => e.id as string);
    const world: World = { data: { submissions: [], archive, unpurged: { total: 150, refused: refusedIds.map((id) => ({ id, reason: "its worktree has uncommitted changes" })), unindexed: [] } }, containers: [], hubOptions: { purgeRefusals: Object.fromEntries(refusedIds.map((id) => [id, refusal])) } };
    const o = await runJanitor(world, { ...APPLYING, history: { maxPurgesPerRun: 500 } });
    expect(o.last.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    for (const id of REQUIREMENTS) expect(evaluate(id, o), id).toMatchObject({ status: "passed" });
    expect(o.records["report"].headline).toBe("applied: archived 0, purged 110, removed 0 container(s); 0 unknown, 0 refused, 0 failed; 30 purge(s) blocked by the hub; no findings");
    expect(o.records["report"].runFiles).toMatchObject({ runs: 0, complete: true, notPurged: 40, refusedBefore: 30, refusedReasons: [{ reason: "its worktree has uncommitted changes", count: 30 }] });
    const purged = new Set(archive.filter((e) => e.purgedAt !== undefined).map((e) => e.id));
    expect(purged).toEqual(new Set(clean.map((e) => e.id)));
  });

  it("applies a full plan of 50 archives, 20 purges and 50 removals end to end", async () => {
    const live = Array.from({ length: 50 }, (_, i) => fakeSubmission({ id: submissionId(i), state: "succeeded", updatedAt: ago(20 + i), acceptedAt: ago(21 + i) }));
    const archived = Array.from({ length: 20 }, (_, i) => fakeArchiveEntry({ id: submissionId(100 + i), state: "succeeded", archivedAt: ago(100 + i), acceptedAt: ago(130 + i) }));
    const containers: Container[] = Array.from({ length: 50 }, (_, i) => ({ id: hexId(i), run: `run-${submissionId(i)}`, state: "exited", createdAt: dockerTime(3) }));
    const world: World = { data: { submissions: live, archive: archived }, containers };
    const o = await runJanitor(world, APPLYING);
    expect(o.last.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    for (const id of REQUIREMENTS) expect(evaluate(id, o), id).toMatchObject({ status: "passed" });
    expect(o.records["report"].headline).toBe("applied: archived 50, purged 20, removed 50 container(s); 0 unknown, 0 refused, 0 failed; no findings");
    expect(rmCalls(o)).toHaveLength(50);
    expect(world.data.submissions).toEqual([]);
  });
});
