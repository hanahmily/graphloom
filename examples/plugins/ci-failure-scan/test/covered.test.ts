// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { CODING_AGENT, COVERED_READS, GET_JOB_LOG, LIST_JOBS, LIST_PULLS, LIST_PULL_FILES, LIST_WORKFLOW_RUNS } from "../src/constants.js";
import { simulate, validatorById } from "../src/index.js";
import { CONSISTENT_WORLD, WINDOW, sampleConfig, type FakePull, type World } from "../src/samples.js";

const FP = "fdf026ad633b";
const config = sampleConfig({ analyze: { enabled: true } });
const grant = (ids: string[]) => [LIST_WORKFLOW_RUNS, LIST_JOBS, GET_JOB_LOG, CODING_AGENT, ...COVERED_READS].filter((e) => !ids.includes(e.id)).map((e) => ({ id: e.id, version: e.version, effectGranted: true })) as never;
const answer = {
  fingerprint: FP,
  merges: [],
  rootCause: "Merge counts one series too many",
  claims: [{ statement: "Merge adds one", citations: [{ source: "repo", fingerprint: "", path: "series/merge.go", line: 3, quote: "len(a) + len(b) + 1" }] }],
  proposedChange: "drop the + 1",
  confidence: "established",
};
const run = (pulls: FakePull[] | undefined, over: Partial<Omit<Parameters<typeof simulate>[0], "world">> & { world?: Partial<World> } = {}) => {
  const { world, ...rest } = over;
  return simulate({
    config,
    world: { ...CONSISTENT_WORLD, ...(pulls !== undefined ? { pulls } : {}), ...world } as World,
    executors: grant([]),
    repo: { "series/merge.go": ["package series", "func Merge(a, b []int) int {", "\treturn len(a) + len(b) + 1", "}"] },
    agent: () => ({ output: answer }),
    ...rest,
  } as never);
};
const stopOf = (r: ReturnType<typeof simulate>) => (r.last.action as { stop: { blocker: string; outcome: string } }).stop;
const open = (n: number, title: string, over: Partial<FakePull> = {}): FakePull => ({ number: n, title, state: "open", ...over });

describe("Already covered?", () => {
  it("reads the open and the closed pull requests once, and a cluster no pull request names is uncovered", () => {
    const r = run([open(1, "Unrelated docs", { files: ["README.md"] })]);
    expect(r.reads[LIST_PULLS.id]).toHaveLength(2);
    expect(r.reads[LIST_PULL_FILES.id]).toHaveLength(1);
    expect(stopOf(r).outcome).toBe("analyzed");
    expect(stopOf(r).blocker).toContain(`${FP}: uncovered`);
    expect(r.receipts.map((x) => x.stageId)).toContain("covered");
  });

  it("is covered-by the pull request on this graph's own branch, and the run ends covered", () => {
    const r = run([open(7, "ci: fix", { headRef: `graphloom/ci-fix/${FP}` })]);
    expect(stopOf(r).outcome).toBe("covered");
    expect(stopOf(r).blocker).toContain(`${FP}: covered-by #7`);
  });

  it("is covered-by a pull request whose title names the failing test and whose files touch what the analysis cited", () => {
    const r = run([open(8, "Fix TestMergeSeries off by one", { files: ["series/merge.go", "series/merge_test.go"] })]);
    expect(stopOf(r).outcome).toBe("covered");
    expect(stopOf(r).blocker).toContain(`${FP}: covered-by #8`);
  });

  it("is only possibly covered by a title alone or a cited file alone: an unsure answer is never uncovered", () => {
    const title = run([open(9, "Make TestMergeSeries less flaky", { files: ["docs/x.md"] })]);
    expect(stopOf(title).blocker).toContain(`${FP}: possibly-covered-by #9`);
    const file = run([open(10, "Refactor merge", { files: ["series/merge.go"] })]);
    expect(stopOf(file).blocker).toContain(`${FP}: possibly-covered-by #10`);
    expect(stopOf(file).outcome).toBe("covered");
  });

  it("is fixed-on-base by a pull request merged after the last failing run that names it", () => {
    const r = run([{ number: 11, title: "Fix TestMergeSeries", state: "closed", merged: true, closedAt: "2026-12-28T14:30:00Z" }]);
    expect(stopOf(r).blocker).toContain(`${FP}: fixed-on-base #11`);
    expect(stopOf(r).outcome).toBe("covered");
  });

  it("is back (uncovered) when the pull request merged before the last failing run, and cooling down after a closed attempt", () => {
    const back = run([{ number: 12, title: "Fix TestMergeSeries", state: "closed", merged: true, closedAt: "2026-12-27T14:30:00Z" }]);
    expect(stopOf(back).blocker).toContain(`${FP}: uncovered`);
    expect(stopOf(back).blocker).toContain("the failure is back");
    const tried = run([{ number: 13, title: "Fix TestMergeSeries", state: "closed", closedAt: "2026-12-26T14:30:00Z" }]);
    expect(stopOf(tried).blocker).toContain(`${FP}: possibly-covered-by #13`);
    const old = run([{ number: 14, title: "Fix TestMergeSeries", state: "closed", closedAt: "2026-12-01T14:30:00Z" }]);
    expect(stopOf(old).blocker).toContain(`${FP}: uncovered`);
  });

  it("does not call a cluster uncovered when a file list was cut or a pull request targets another branch", () => {
    const cut = run([open(20, "Refactor", { files: ["README.md"], filesCut: true })]);
    expect(stopOf(cut).blocker).toContain(`${FP}: possibly-covered-by`);
    expect(stopOf(cut).blocker).toContain("file list of an open pull request was cut");
    const other = run([open(21, "ci: fix", { headRef: `graphloom/ci-fix/${FP}`, baseRef: "release-0.9" })]);
    expect(stopOf(other).blocker).toContain(`${FP}: possibly-covered-by #21`);
    const merged = run([{ number: 22, title: "Fix TestMergeSeries", state: "closed", merged: true, closedAt: "2026-12-28T14:30:00Z", baseRef: "release-0.9" }]);
    expect(stopOf(merged).blocker).toContain(`${FP}: uncovered`);
  });

  it("enforces maxPulls exactly: pulls past it are dropped and the list is not complete", () => {
    const many = Array.from({ length: 5 }, (_, i) => open(100 + i, `Unrelated ${i}`));
    const r = run(many, { config: sampleConfig({ analyze: { enabled: true }, covered: { maxPulls: 3 } }) });
    expect(stopOf(r).blocker).toContain("list was cut at 3");
  });

  it("reports a stale open pull request and still opens nothing", () => {
    const r = run([open(15, "ci: fix", { headRef: `graphloom/ci-fix/${FP}`, updatedAt: "2026-12-10T10:00:00Z" })]);
    expect(stopOf(r).blocker).toContain("stale: #15 is open and was last updated 2026-12-10T10:00:00Z");
    expect(stopOf(r).outcome).toBe("covered");
  });

  it("is possibly covered when the list was cut or a read failed, never a stop", () => {
    const cut = run([open(1, "Unrelated")], { world: { pullsComplete: false } });
    expect(stopOf(cut).blocker).toContain(`${FP}: possibly-covered-by`);
    const failed = run([open(1, "Unrelated")], { override: (job) => (job.executor?.id === LIST_PULLS.id ? { fail: "GitHub answered 502" } : undefined) });
    expect(stopOf(failed).blocker).toContain("could not be listed");
    expect(failed.decisions.some((d) => d.action.type === "supervise")).toBe(false);
  });

  it("is skipped, said so, when the runner does not serve the pull request reads: nothing is fixed unchecked", () => {
    const r = run([], { executors: grant([LIST_PULLS.id]) });
    expect(stopOf(r).outcome).toBe("analyzed");
    expect(stopOf(r).blocker).toContain("does not serve");
    expect(r.calls).not.toContain(LIST_PULLS.id);
  });

  it("does not run when no cause was established", () => {
    const r = run([], { agent: () => ({ output: { ...answer, confidence: "likely" } }) });
    expect(r.calls).not.toContain(LIST_PULLS.id);
  });

  it("is judged by coverage-recorded: inconclusive before the reads, passed after", () => {
    const r = run([open(7, "ci: fix", { headRef: `graphloom/ci-fix/${FP}` })]);
    const validator = validatorById("coverage-recorded")!;
    const input = (evidence: typeof r.evidence) => ({ requirementId: "coverage-recorded", statement: "", evidence, config, request: `Scan CI failures for ${WINDOW.key}.` }) as never;
    expect(validator.evaluate(input(r.evidence.filter((e) => (e.payload as { producer?: { stageId?: string } }).producer?.stageId !== "covered")))).toMatchObject({ status: "inconclusive" });
    expect(validator.evaluate(input(r.evidence))).toMatchObject({ status: "passed" });
  });
});
