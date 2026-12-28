// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createScriptedGraph, dispatch, observe, stop, validate, type EvidenceRecord, type GraphDefinition, type ExecutorTokenUsage, type JobSpec, type Validator } from "@graphloom/sdk";
import { createScriptedRunner, type JobContext } from "@graphloom/runner";
import { createController, loadRunState, type DurableRunState } from "@graphloom/controller";
import { formatRunStats, loadRunStats, runStats } from "../src/stats.js";
import { execFileAsync, makeCliEnv, repoRoot } from "./cli-env.js";
import { HELLO_VERSION } from "@graphloom/testkit";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, "fixtures/stats");
const cli = path.join(repoRoot, "apps/graphloom/dist/main.js");

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

describe("graphloom stats on recorded runs (#150)", () => {
  it("reports a run saved before the usage ledger, per stage and in total, saying what is estimated", async () => {
    // Trimmed from issue-fix run 395ec998-6e4 (hanahmily/graphloom#122): budgets were set once, never edited.
    const stats = await loadRunStats(path.join(fixtures, "395ec998-6e4"));
    expect(stats).toMatchObject({ runId: "395ec998-6e4", graphId: "issue-fix", status: "succeeded", generations: 5 });
    expect(stats.usageSource.kind).toBe("estimated");
    expect(stats.stages).toEqual([
      expect.objectContaining({ stageId: "fix", attempts: 4, agentInvocations: 91, receipts: { valid: 5, invalidated: 15 } }),
      expect.objectContaining({ stageId: "review", attempts: 4, agentInvocations: 215, receipts: { valid: 1, invalidated: 0 } }),
    ]);
    expect(stats.stages[1]!.jobs).toMatchObject({ total: 22, agent: 13, command: 9, byPurpose: { review: 8 } });
    // Its stage counts predate counting settlement-charged calls: the rest is not attributed to anyone.
    expect(stats.agentInvocations).toEqual({ stages: 306, stagesExactness: "lower bound", unattributed: 17, total: 323, exactness: "estimate" });
    expect(stats.budgets.find((b) => b.budget === "jobs")).toMatchObject({ used: 64, exactness: "estimate" });
    expect(stats.budgets.find((b) => b.budget === "activeMs")).toMatchObject({ used: 5_445_466 });
    expect(stats.jobs).toMatchObject({ recorded: 49, budgetUsed: 64, environmentChecks: 2, exactness: "lower bound" });
    expect(stats.versionTransitions).toEqual({ intake: 1, reenter: 3, resume: 1 });
    expect(stats.supervisor).toMatchObject({ episodes: 3, exactness: "lower bound", source: "episode ids referenced in run state" });
    expect(stats.span?.wallMs).toBe(Date.parse("2026-10-18T11:43:22.301Z") - Date.parse("2026-10-18T04:34:24.311Z"));
  });

  it("does not trust budget deltas a hand edit made meaningless", async () => {
    // Trimmed from run 4c70ff66-dd9 (#119): intake budgets were raised to 1,000,000 by hand mid-run.
    const stats = await loadRunStats(path.join(fixtures, "4c70ff66-dd9"));
    expect(stats.agentInvocations).toEqual({ stages: 803, stagesExactness: "lower bound", exactness: "lower bound" });
    for (const budget of ["jobs", "decisions", "corrections", "activeMs"]) {
      const line = stats.budgets.find((b) => b.budget === budget)!;
      expect(line.exactness, budget).toBe("unknown");
      expect(line.used, budget).toBeUndefined();
    }
    expect(stats.jobs.budgetUsed).toBeUndefined();
    expect(stats.stages.map((s) => [s.stageId, s.attempts, s.agentInvocations])).toEqual([
      ["fix", 11, 182],
      ["review", 11, 621],
    ]);
    expect(stats.remedies.count).toBe(9);
    expect(formatRunStats(stats)).toContain("calls outside the stages unknown (the agent budget was edited by hand)");
  });

  it("counts a resumed legacy run's historical episodes with its newly recorded one, as a lower bound (#151 review)", async () => {
    // 4c70ff66-dd9 predates episode records: its state names 23 episodes.
    const legacy = await loadRunState(path.join(fixtures, "4c70ff66-dd9"));
    expect(runStats(legacy).supervisor).toMatchObject({ episodes: 23, exactness: "lower bound" });
    // It resumes and records its first supervisor turn, in a new episode.
    const record = { episodeId: "ep-new00001", turn: 1, runId: legacy.runId, at: "2026-10-19T00:00:00Z", providerCalls: 3 } as never;
    const resumed = { ...legacy, supervisorEpisodes: [record] } as DurableRunState;
    const stats = runStats(resumed);
    expect(stats.supervisor).toEqual({
      episodes: 24,
      turns: 1,
      providerCalls: 3,
      source: "episode records and episode ids referenced in run state",
      exactness: "lower bound",
      transitions: [],
      // Nothing pinned it and the record predates the harness field.
      byHarness: [{ harness: "unknown", episodes: 1, turns: 1, providerCalls: 3, turnsWithUsage: 0, attribution: "inferred" }],
    });
    expect(formatRunStats(stats)).toContain("supervisor: 24 episodes, 1 recorded turns, 3 recorded provider calls (lower bound");
  });

  it("reports supervisor use per harness across resume --supervisor transitions, with token usage where the harness reported it (S6)", () => {
    const legacy = (episodeId: string, at: string, providerCalls: number) => ({ episodeId, turn: 1, runId: "moved", at, providerCalls }) as never;
    const recorded = (episodeId: string, turn: number, at: string, harness: string, providerCalls: number, usage?: Record<string, number>) =>
      ({ episodeId, turn, runId: "moved", at, providerCalls, harness, ...(usage !== undefined ? { usage } : {}) }) as never;
    const state = {
      runId: "moved",
      status: "succeeded",
      generation: 1,
      activeVersion: "g@1",
      receipts: [],
      evidence: [],
      definition: { graphId: "g", version: "1", stages: [], requirements: [], defaultValidators: [] },
      budgets: { agentInvocations: 50 },
      intake: { task: {}, bundle: { graphId: "g" }, budgets: { agentInvocations: 64 } },
      versionHistory: [],
      supervisorSelection: { harness: "codex", source: "flag", reason: "resume --supervisor codex", generation: 1, at: "2026-10-27T03:00:00.000Z" },
      supervisorBinding: { sessionId: "s", provider: "codex", modelId: "default", switchJournal: [], harness: "codex" },
      supervisorTransitions: [
        { from: "pi", to: "claude-code", reason: "Pi's provider is out of credit", generation: 1, at: "2026-10-27T01:00:00.000Z", evidenceRef: "ev-1" },
        { from: "claude-code", to: "codex", reason: "session limit", generation: 1, at: "2026-10-27T02:00:00.000Z", evidenceRef: "ev-2" },
      ],
      supervisorEpisodes: [
        // Written before records named their harness: attributed to pi, the pin before the first transition.
        legacy("ep-1", "2026-10-27T00:10:00.000Z", 3),
        legacy("ep-2", "2026-10-27T00:20:00.000Z", 2),
        // ep-2 continued on Claude Code after the move.
        recorded("ep-2", 2, "2026-10-27T01:10:00.000Z", "claude-code", 2, { inputTokens: 12000, outputTokens: 300, cacheReadTokens: 9000, costUsd: 0.05 }),
        recorded("ep-3", 1, "2026-10-27T02:10:00.000Z", "codex", 1, { inputTokens: 17000, outputTokens: 120 }),
        recorded("ep-3", 2, "2026-10-27T02:20:00.000Z", "codex", 1),
      ],
    } as unknown as DurableRunState;
    const stats = runStats(state);
    expect(stats.supervisor).toMatchObject({ episodes: 3, turns: 5, providerCalls: 9, pinned: "codex" });
    expect(stats.supervisor.transitions.map((t) => [t.from, t.to])).toEqual([["pi", "claude-code"], ["claude-code", "codex"]]);
    expect(stats.supervisor.byHarness).toEqual([
      { harness: "pi", episodes: 2, turns: 2, providerCalls: 5, turnsWithUsage: 0, attribution: "inferred" },
      { harness: "claude-code", episodes: 1, turns: 1, providerCalls: 2, turnsWithUsage: 1, usage: { inputTokens: 12000, outputTokens: 300, cacheReadTokens: 9000, costUsd: 0.05 }, attribution: "recorded" },
      { harness: "codex", episodes: 1, turns: 2, providerCalls: 2, turnsWithUsage: 1, usage: { inputTokens: 17000, outputTokens: 120 }, attribution: "recorded" },
    ]);
    const text = formatRunStats(stats);
    expect(text).toContain("; pinned to codex");
    expect(text).toContain("  pi: 2 episodes, 2 turns, 5 provider calls, no token usage reported (harness inferred from the pin for records before S6)");
    expect(text).toContain("  claude-code: 1 episodes, 1 turns, 2 provider calls, 12,000 in / 300 out tokens (9,000 cache read), $0.05");
    expect(text).toContain("  codex: 1 episodes, 2 turns, 2 provider calls, 17,000 in / 120 out tokens (1 of 2 turns reported usage)");
    expect(text).toContain("  moved pi -> claude-code at 2026-10-27T01:00:00.000Z: Pi's provider is out of credit");

    // Without transitions, a record without its harness is the pin's.
    const plain = runStats({ ...state, supervisorTransitions: [], supervisorEpisodes: [legacy("ep-1", "2026-10-27T00:10:00.000Z", 1)] } as DurableRunState);
    expect(plain.supervisor.byHarness).toEqual([{ harness: "codex", episodes: 1, turns: 1, providerCalls: 1, turnsWithUsage: 0, attribution: "inferred" }]);
  });

  it("handles a state missing every optional field", () => {
    const bare = {
      runId: "bare",
      status: "stopped",
      generation: 1,
      activeVersion: "g@1",
      current: { stageId: "a", attempt: 1 },
      receipts: [],
      evidence: [],
      definition: { graphId: "g", version: "1", stages: [{ id: "a", name: "A", requirementIds: [] }], requirements: [], defaultValidators: [] },
      budgets: { agentInvocations: 60, jobs: 120, decisions: 500, corrections: 8 },
      intake: { task: {}, bundle: { graphId: "g" }, budgets: { agentInvocations: 64, jobs: 128, decisions: 512, corrections: 8 } },
      versionHistory: [],
    } as never;
    const stats = runStats(bare);
    expect(stats.stages).toEqual([expect.objectContaining({ stageId: "a", attempts: 1, agentInvocations: 0 })]);
    expect(stats.budgets.map((b) => [b.budget, b.used])).toEqual([
      ["agentInvocations", 4],
      ["jobs", 8],
      ["decisions", 12],
      ["corrections", 0],
    ]);
    expect(stats.span).toBeUndefined();
    expect(formatRunStats(stats)).toContain("run bare");
  });

  it("prints a table, or JSON with --json, by state directory or by run id under --state-root, leaving the state untouched", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "gl-stats-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    await cp(path.join(fixtures, "395ec998-6e4"), path.join(root, "395ec998-6e4"), { recursive: true });
    const before = await readFile(path.join(root, "395ec998-6e4/state.json"), "utf8");

    const table = await execFileAsync(process.execPath, [cli, "stats", path.join(root, "395ec998-6e4")]);
    expect(table.stdout).toMatch(/^stage\s+attempts\s+agent calls\s+jobs/m);
    expect(table.stdout).toMatch(/^review\s+4\s+215\s+22\s+13\s+9\s+8\s+1\/0$/m);
    expect(table.stdout).toMatch(/^agentInvocations\s+323\s+999677\s+1000000\s+1000000\s+estimate$/m);
    expect(table.stdout).toContain(
      "agent calls: 306 by stage jobs (lower bound), 17 not attributed (the supervisor, reviewer and repairs, or stage calls the run did not count per stage), 323 in total (estimate)",
    );

    const json = await execFileAsync(process.execPath, [cli, "stats", "395ec998-6e4", "--state-root", root, "--json"]);
    const parsed = JSON.parse(json.stdout) as { runId: string; agentInvocations: { total: number } };
    expect(parsed).toMatchObject({ runId: "395ec998-6e4", agentInvocations: { total: 323 } });
    expect(await readFile(path.join(root, "395ec998-6e4/state.json"), "utf8")).toBe(before);
  });

  it("is exact for a run that keeps the usage ledger", async () => {
    const env = await makeCliEnv(cleanups);
    await writeFile(path.join(env.dir, "task.yaml"), `graph: hello\nrepo: ./test-repo\nrequest: "Write the greeting."\nbudgets:\n  agentInvocations: 30\n`);
    const report = await createController().run({
      taskPath: path.join(env.dir, "task.yaml"),
      plugin: createScriptedGraph({ definition: helloDefinition, advances: completes }),
      validators,
      runner: createScriptedRunner({ jobs: [agent, agent] }),
      stateRoot: env.stateRoot,
      runId: "ledger-stats",
    });
    expect(report.status, `${report.stopReason}: ${report.blocker}`).toBe("succeeded");
    const state = await loadRunState(report.stateDir);
    const stats = runStats(state);
    expect(stats.usageSource).toEqual({ kind: "ledger", exactness: "exact" });
    // Two scripted agent jobs, each charged one call at settlement (the runner
    // reserves none): both count for their stages, and nothing is the supervisor's.
    expect(stats.budgets.find((b) => b.budget === "agentInvocations")).toMatchObject({ used: 2, left: 28, granted: 30, intake: 30, exactness: "exact" });
    expect(stats.budgets.find((b) => b.budget === "jobs")).toMatchObject({ used: 2, exactness: "exact" });
    expect(stats.budgets.find((b) => b.budget === "decisions")?.used).toBe(6);
    expect(stats.stages.map((s) => [s.stageId, s.agentInvocations])).toEqual([
      ["write", 1],
      ["review", 1],
    ]);
    expect(stats.agentInvocations).toEqual({ stages: 2, stagesExactness: "exact", outsideStages: 0, total: 2, exactness: "exact" });
    expect(stats.supervisor).toMatchObject({ episodes: 0 });
  }, 60_000);
});

describe("graphloom stats: what a run truly cost (docs/design-typescript-core.md §10.1)", () => {
  it("sums every agent job's reported usage across harnesses, says how many reported, and reports cost only where a harness did", async () => {
    const env = await makeCliEnv(cleanups);
    await writeFile(path.join(env.dir, "task.yaml"), `graph: hello\nrepo: ./test-repo\nrequest: "Write the greeting."\n`);
    // Write runs on Claude Code (tokens and a cost), review on Codex (tokens, no cost), a second review on Pi (nothing reported).
    const claudeUsage = { inputTokens: 1_200, outputTokens: 300, cacheReadTokens: 40_000, cacheWriteTokens: 2_000, costUsd: 0.42 };
    const codexUsage = { inputTokens: 5_000, outputTokens: 700, cacheReadTokens: 9_000, cacheWriteTokens: 0 };
    const withUsage = (usage: ExecutorTokenUsage | undefined) => async (job: JobSpec, ctx: JobContext) => ({ ...(await agent(job, ctx)), ...(usage !== undefined ? { usage } : {}) });
    const report = await createController().run({
      taskPath: path.join(env.dir, "task.yaml"),
      plugin: createScriptedGraph({ definition: helloDefinition, advances: [...completes.slice(0, 4), completes[3]!, ...completes.slice(4)] }),
      validators,
      runner: createScriptedRunner({ jobs: [withUsage(claudeUsage), withUsage(codexUsage), withUsage(undefined)] }),
      stateRoot: env.stateRoot,
      runId: "cost-stats",
    });
    expect(report.status, `${report.stopReason}: ${report.blocker}`).toBe("succeeded");
    const stats = await loadRunStats(report.stateDir);
    expect(stats.cost).toMatchObject({
      source: "ledger",
      since: "intake",
      tokens: {
        total: { inputTokens: 6_200, outputTokens: 1_000, cacheReadTokens: 49_000, cacheWriteTokens: 2_000, total: 58_200 },
        jobs: { total: 58_200 },
        supervisor: { total: 0 },
        exactness: "lower bound",
      },
      coverage: { jobs: { ran: 3, reported: 2 }, supervisorTurns: { ran: 0, reported: 0 } },
      cost: { costUsd: 0.42, reported: 1, of: 3 },
      interventions: { count: 0, byKind: {}, resumes: 0, exactness: "exact" },
      outcome: { status: "succeeded", stopReason: "complete" },
      wall: { exactness: "exact" },
    });
    expect(stats.cost.wall.totalMs).toBeGreaterThanOrEqual(stats.cost.wall.runningMs!);
    const text = formatRunStats(stats);
    expect(text).toContain("  tokens: 58,200 (6,200 in, 1,000 out, 49,000 cache read, 2,000 cache write) (lower bound)");
    expect(text).toContain("  usage reported by 2 of 3 agent jobs and 0 of 0 supervisor turns");
    expect(text).toContain("  reported cost: $0.42, cost reported for 1 of 3 (1 of 3 jobs, 0 of 0 supervisor turns); not an estimate");
    expect(text).toContain("  operator interventions: 0 (exact); 0 resumes recorded, automatic ones included");
    expect(text).toMatch(/^ {2}wall time: .* \(exact\): .* running, .* waiting on a clock, .* not running/m);

    // The same through the CLI, as JSON.
    const json = JSON.parse((await execFileAsync(process.execPath, [cli, "stats", report.stateDir, "--json"])).stdout) as { cost: { tokens: { total: { total: number } }; coverage: unknown } };
    expect(json.cost.tokens.total.total).toBe(58_200);
    expect(json.cost.coverage).toEqual({ jobs: { ran: 3, reported: 2 }, supervisorTurns: { ran: 0, reported: 0 } });
  }, 60_000);

  it("reports an old run's tokens and interventions as unknown, never as zero", async () => {
    const stats = await loadRunStats(path.join(fixtures, "395ec998-6e4"));
    expect(stats.cost).toMatchObject({ source: "none", tokens: { exactness: "unknown" }, interventions: { resumes: 1, exactness: "unknown" }, outcome: { status: "succeeded" } });
    expect(stats.cost.tokens.total).toBeUndefined();
    expect(stats.cost.interventions.count).toBeUndefined();
    expect(stats.cost.wall).toMatchObject({ totalMs: Date.parse("2026-10-18T11:43:22.301Z") - Date.parse("2026-10-18T04:34:24.311Z"), exactness: "estimate" });
    const text = formatRunStats(stats);
    expect(text).toContain("  tokens: unknown (the run predates the cost ledger)");
    expect(text).toContain("  operator interventions: unknown (the run predates the cost ledger); 1 resumes recorded, automatic ones included");
    expect(text).not.toMatch(/tokens: 0/);
  });
});

describe("graphloom stats and inspect on a resumed run (#166)", () => {
  const stoppedState = async (): Promise<DurableRunState> => ({
    ...(await loadRunState(path.join(fixtures, "395ec998-6e4"))),
    status: "stopped",
    stopReason: "executor pin mismatch",
    blocker: "pinned executor claude changed",
  });

  it("shows a stopped run's reason in the table and JSON", async () => {
    const stats = runStats(await stoppedState());
    expect(stats.stopReason).toBe("executor pin mismatch");
    expect(formatRunStats(stats)).toContain("stopped (executor pin mismatch)");
    expect(JSON.parse(JSON.stringify(stats))).toMatchObject({ stopReason: "executor pin mismatch" });
  });

  it("shows no previous stop reason as current once the run is running", async () => {
    // A resume now clears the reason; a state saved before that still carries it.
    const stats = runStats({ ...(await stoppedState()), status: "running" });
    expect(stats).not.toHaveProperty("stopReason");
    expect(JSON.parse(JSON.stringify(stats))).not.toHaveProperty("stopReason");
    const text = formatRunStats(stats);
    expect(text).toMatch(/^run 395ec998-6e4 .* running$/m);
    expect(text).not.toContain("executor pin mismatch");
  });

  it("inspect shows the reason for a stopped run and none for a running one", async () => {
    const env = await makeCliEnv(cleanups);
    await writeFile(path.join(env.dir, "task.yaml"), `graph: hello\nrepo: ./test-repo\nrequest: "Write the greeting."\n`);
    const report = await createController().run({
      taskPath: path.join(env.dir, "task.yaml"),
      plugin: createScriptedGraph({ definition: helloDefinition, advances: completes }),
      validators,
      runner: createScriptedRunner({ jobs: [agent, agent] }),
      stateRoot: env.stateRoot,
      runId: "inspect-stale",
    });
    const dir = report.stateDir;
    const base = await loadRunState(dir);
    const write = async (state: DurableRunState) => writeFile(path.join(dir, "state.json"), JSON.stringify(state));
    const inspect = async () => JSON.parse((await execFileAsync(process.execPath, [cli, "inspect", dir])).stdout) as Record<string, unknown>;

    const stopped: DurableRunState = { ...base, status: "stopped", stopReason: "executor pin mismatch", blocker: "pinned executor claude changed" };
    await write(stopped);
    expect(await inspect()).toMatchObject({ status: "stopped", stopReason: "executor pin mismatch", blocker: "pinned executor claude changed" });
    await write({ ...stopped, status: "running" });
    const running = await inspect();
    expect(running).toMatchObject({ status: "running" });
    expect(running).not.toHaveProperty("stopReason");
    expect(running).not.toHaveProperty("blocker");
  });
});

const helloDefinition: GraphDefinition = {
  graphId: "hello",
  version: HELLO_VERSION,
  stages: [
    { id: "write", name: "Write", requirementIds: ["greeting-bytes"] },
    { id: "review", name: "Review", requirementIds: ["independent-review"] },
  ],
  requirements: [
    {
      id: "greeting-bytes",
      statement:
        "GREETING.txt contains exactly the UTF-8 bytes Hello, GraphLoom!\\n and is the only changed path in the workspace (excluding Git metadata).",
      evidenceSchema: "workspace-bytes-v1",
    },
    {
      id: "independent-review",
      statement: "An independent read-only reviewer approves the current GREETING.txt revision against the pinned task.",
      evidenceSchema: "review-verdict-v1",
    },
  ],
  defaultValidators: [
    { requirementId: "greeting-bytes", validatorId: "exact-greeting", version: "1" },
    { requirementId: "independent-review", validatorId: "independent-reviewer", version: "1", independence: "separate-reviewer" },
  ],
};
const latest = (evidence: EvidenceRecord[], kind: string) => [...evidence].reverse().find((e) => e.kind === kind)?.payload as Record<string, unknown> | undefined;
const validators: Record<string, Validator> = {
  "exact-greeting": {
    evaluate: ({ evidence }) => (latest(evidence, "file")?.bytes === "Hello, GraphLoom!\n" ? { status: "passed", reason: "ok" } : { status: "inconclusive", reason: "missing" }),
  },
  "independent-reviewer": {
    evaluate: ({ evidence }) => (latest(evidence, "review")?.verdict === "approved" ? { status: "passed", reason: "ok" } : { status: "inconclusive", reason: "missing" }),
  },
};
const completes = [
  dispatch({ stageId: "write", kind: "agent", purpose: "work", instruction: "write", writeScope: ["GREETING.txt"] }, "write"),
  observe({ paths: ["GREETING.txt"], includeWorkspaceManifest: true }, "observe"),
  validate({ stageId: "write" }, "validate write"),
  dispatch({ stageId: "review", kind: "agent", purpose: "review", instruction: "review", readOnly: true }, "review"),
  validate({ stageId: "review" }, "validate review"),
  stop({ reason: "complete", blocker: "none" }, "done"),
];
const agent = async (job: JobSpec, ctx: JobContext) => {
  if (job.purpose === "review") return { status: "ok" as const, summary: "approved", evidence: [{ kind: "review" as const, payload: { verdict: "approved" } }] };
  await writeFile(path.join(ctx.worktreePath, "GREETING.txt"), "Hello, GraphLoom!\n");
  return { status: "ok" as const, summary: "wrote" };
};
