// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createScriptedRunner } from "@graphloom/runner";
import { BASE_REFRESH_SCHEMA, describeBaseMoves, dispatch, refreshBase, stop, type BaseRefreshRecord, type GraphPlugin, type RefreshBaseSpec, type RunView } from "@graphloom/sdk";
import { createController, loadRunState, saveRunState } from "./index.js";
import { candidateChange } from "./worktree.js";

const execFileAsync = promisify(execFile);

const temps: string[] = [];
afterEach(async () => {
  while (temps.length > 0) await rm(temps.pop()!, { recursive: true, force: true });
});

const git = async (cwd: string, ...args: string[]) => (await execFileAsync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", ...args], { cwd })).stdout.trim();

async function commit(repo: string, files: Record<string, string>, message: string): Promise<string> {
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(repo, file)), { recursive: true });
    await writeFile(path.join(repo, file), text);
  }
  await git(repo, "add", ".");
  await git(repo, "commit", "-q", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

const MANIFEST = { graphId: "based", version: "1.0.0", sdkProtocol: 2, entryPoints: { createGraph: "./dist/index.js" } };

/** An upstream repository, a clone of it the run starts from (its base fetched from the remote), and a task file. */
async function makeEnv() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gl-base-move-"));
  temps.push(dir);
  const upstream = path.join(dir, "upstream");
  await mkdir(upstream);
  await git(upstream, "init", "-q", "-b", "main");
  const first = await commit(upstream, { "calc.go": "package calc\n\nfunc Add(a, b int) int { return a + b }\n", "notes.txt": "one\ntwo\nthree\n" }, "first");
  const clone = path.join(dir, "clone");
  await git(dir, "clone", "-q", upstream, clone);
  const bundle = path.join(dir, "plugins", "based");
  await mkdir(path.join(bundle, "dist"), { recursive: true });
  await writeFile(path.join(bundle, "dist", "index.js"), "export function createGraph() { throw new Error('in-process plugin only'); }\n");
  await writeFile(path.join(bundle, "graphloom.manifest.json"), JSON.stringify(MANIFEST));
  const taskPath = path.join(dir, "task.yaml");
  await writeFile(taskPath, `graph: based\nrepo: ${path.relative(dir, clone)}\nbaseSource: remote\nrequest: "Go."\n`);
  return { dir, upstream, clone, first, taskPath, stateRoot: path.join(dir, "state") };
}

const refreshes = (view: Pick<RunView, "evidence">): BaseRefreshRecord[] =>
  view.evidence.map((e) => e.payload as BaseRefreshRecord).filter((p) => p !== null && typeof p === "object" && p.schema === BASE_REFRESH_SCHEMA);

/**
 * A one-node graph: one agent job that changes the worktree, then the refreshes the test names, then a stop.
 */
function graph(steps: RefreshBaseSpec[]): { plugin: GraphPlugin; views: RunView[] } {
  const views: RunView[] = [];
  const plugin: GraphPlugin = {
    describe: () => ({
      graphId: "based", version: "1.0.0",
      stages: [{ id: "s", name: "S", requirementIds: ["r"] }],
      requirements: [{ id: "r", statement: "r", evidenceSchema: "x-v1" }],
      defaultValidators: [{ requirementId: "r", validatorId: "v", version: "1" }],
    }),
    advance: (view) => {
      views.push(view);
      const done = refreshes(view).length;
      if (view.privateState !== "changed") return dispatch({ stageId: "s", kind: "agent", purpose: "work", instruction: "change", writeScope: ["."] }, "change the code", "changed");
      if (done < steps.length) return refreshBase(steps[done]!, `refresh ${done + 1}`);
      return stop({ reason: "done", blocker: "the test's steps ran" }, "stop");
    },
  };
  return { plugin, views };
}

/** The scripted agent job: the run's change, written into the worktree. */
function changing(files: Record<string, string>) {
  return createScriptedRunner({
    jobs: [async (_job, ctx) => {
      for (const [file, text] of Object.entries(files)) await writeFile(path.join(ctx.worktreePath, file), text);
      return { status: "ok", summary: "changed" };
    }],
  });
}

const CHANGED_CALC = "package calc\n\nfunc Add(a, b int) int { return a + b }\n\nfunc Sub(a, b int) int { return a - b }\n";

describe("refresh_base: a graph refreshes the run's base (docs/design-typescript-core.md §21)", () => {
  it("records a cheap no-op when the base has not moved, and moves nothing", async () => {
    const env = await makeEnv();
    const { plugin } = graph([{ stageId: "s", rebase: true }]);
    const report = await createController().run({ taskPath: env.taskPath, plugin, validators: {}, runner: changing({ "calc.go": CHANGED_CALC }), stateRoot: env.stateRoot, runId: "nomove" });
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "stopped", stopReason: "done" });
    const state = await loadRunState(report.stateDir);
    const [record] = refreshes(state);
    expect(record).toMatchObject({ schema: BASE_REFRESH_SCHEMA, stageId: "s", source: "remote", remote: "origin", branch: "main", head: env.first, previous: env.first, base: env.first, rebase: true, moved: false, behind: false, incoming: [], incomingTotal: 0, conflicts: [] });
    expect(state.runBase).toBeUndefined();
    // The record is stamped with the candidate as it stands, which is the one the base never moved under.
    const stamped = state.evidence.find((e) => (e.payload as { schema?: string }).schema === BASE_REFRESH_SCHEMA)!;
    expect(stamped.candidateDigest).toBe((await candidateChange(report.worktreePath, env.first)).digest);
  });

  it("moves a base that moved: the run's branch points at the fetched head, the change carries over cleanly, uncommitted, and the candidate is a new one", async () => {
    const env = await makeEnv();
    const { plugin } = graph([{ stageId: "s", rebase: true }]);
    // Upstream moves after the run started, before the refresh: another change merged to main.
    const controller = createController();
    const runner = createScriptedRunner({
      jobs: [async (_job, ctx) => {
        await writeFile(path.join(ctx.worktreePath, "calc.go"), CHANGED_CALC);
        await writeFile(path.join(ctx.worktreePath, "sub_test.go"), "package calc\n");
        await commit(env.upstream, { "notes.txt": "one\ntwo\nthree\nfour\n", "mul.go": "package calc\n" }, "upstream: mul");
        return { status: "ok", summary: "changed" };
      }],
    });
    const report = await controller.run({ taskPath: env.taskPath, plugin, validators: {}, runner, stateRoot: env.stateRoot, runId: "moved" });
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "stopped", stopReason: "done" });
    const head = await git(env.upstream, "rev-parse", "HEAD");
    const state = await loadRunState(report.stateDir);
    const [record] = refreshes(state);
    expect(record).toMatchObject({ head, previous: env.first, base: head, moved: true, behind: false, fastForward: true, incomingTotal: 1, incoming: [{ commit: head, subject: "upstream: mul" }], conflicts: [], conflictTotal: 0 });
    expect(state.runBase).toMatchObject({ commit: head, moves: [{ from: env.first, to: head, source: "remote", remote: "origin", branch: "main", conflicts: 0 }] });
    // The run's branch is on the new base; the change is uncommitted on top of it, with the new base's files.
    const wt = report.worktreePath;
    expect(await git(wt, "rev-parse", "HEAD")).toBe(head);
    expect(await git(wt, "rev-parse", "--abbrev-ref", "HEAD")).toBe(state.worktreeBranch);
    expect(await readFile(path.join(wt, "calc.go"), "utf8")).toBe(CHANGED_CALC);
    expect(await readFile(path.join(wt, "sub_test.go"), "utf8")).toBe("package calc\n");
    expect(await readFile(path.join(wt, "notes.txt"), "utf8")).toBe("one\ntwo\nthree\nfour\n");
    expect(await readFile(path.join(wt, "mul.go"), "utf8")).toBe("package calc\n");
    expect((await git(wt, "status", "--porcelain")).split("\n").map((l) => l.trim()).sort()).toEqual(["?? sub_test.go", "M calc.go"]);
    // The operator's clone: its branch, index and working tree untouched; only the remote-tracking ref moved.
    expect(await git(env.clone, "rev-parse", "main")).toBe(env.first);
    expect(await git(env.clone, "status", "--porcelain", "--", ".", ":(exclude)graphloom")).toBe("");
    expect(await git(env.clone, "rev-parse", "refs/remotes/origin/main")).toBe(head);
    // The same bytes on another base are another candidate: every check bound to the old one is earned again.
    const stamped = state.evidence.find((e) => (e.payload as { schema?: string }).schema === BASE_REFRESH_SCHEMA)!;
    const onOld = (await candidateChange(wt, head)).digest;
    expect(stamped.candidateDigest).not.toBe(onOld);
    expect(stamped.candidateDigest).toBe((await candidateChange(wt, head, head)).digest);
    expect(state.candidateDigest).toBe(stamped.candidateDigest);
    // inspect shows where the base stands now, beside the base intake pinned.
    const inspected = await controller.inspect(report.stateDir, { stateRoot: env.stateRoot });
    expect(inspected.base).toMatchObject({ source: "remote", commit: env.first });
    expect(inspected.runBase).toMatchObject({ commit: head, moves: [{ from: env.first, to: head }] });
    // The line watch and hub inspect print under the hub's Base: line.
    expect(describeBaseMoves(state.runBase!.moves)).toBe(`${head.slice(0, 12)} (origin/main, fetched ${state.runBase!.moves[0]!.fetchedAt}; moved 1 time from ${env.first.slice(0, 12)})`);
  });

  it("leaves a text conflict between conflict markers and lists it with both sides' diffs", async () => {
    const env = await makeEnv();
    const { plugin } = graph([{ stageId: "s", rebase: true }]);
    const runner = createScriptedRunner({
      jobs: [async (_job, ctx) => {
        await writeFile(path.join(ctx.worktreePath, "notes.txt"), "one\nTWO (ours)\nthree\n");
        await commit(env.upstream, { "notes.txt": "one\nTWO (theirs)\nthree\n" }, "upstream: edit two");
        return { status: "ok", summary: "changed" };
      }],
    });
    const report = await createController().run({ taskPath: env.taskPath, plugin, validators: {}, runner, stateRoot: env.stateRoot, runId: "conflict" });
    expect(report.status).toBe("stopped");
    const state = await loadRunState(report.stateDir);
    const [record] = refreshes(state);
    expect(record).toMatchObject({ moved: true, conflictTotal: 1 });
    expect(record!.conflicts.map((c) => c.path)).toEqual(["notes.txt"]);
    expect(record!.conflicts[0]!.ours).toContain("+TWO (ours)");
    expect(record!.conflicts[0]!.theirs).toContain("+TWO (theirs)");
    const text = await readFile(path.join(report.worktreePath, "notes.txt"), "utf8");
    expect(text).toMatch(/^<{7} /m);
    expect(text).toContain("TWO (ours)");
    expect(text).toContain("TWO (theirs)");
    expect(state.runBase!.moves[0]).toMatchObject({ conflicts: 1 });
  });

  it("without rebase only reports how far behind the run is", async () => {
    const env = await makeEnv();
    const { plugin } = graph([{ stageId: "s" }]);
    const runner = createScriptedRunner({
      jobs: [async (_job, ctx) => {
        await writeFile(path.join(ctx.worktreePath, "calc.go"), CHANGED_CALC);
        await commit(env.upstream, { "mul.go": "package calc\n" }, "upstream: mul");
        return { status: "ok", summary: "changed" };
      }],
    });
    const report = await createController().run({ taskPath: env.taskPath, plugin, validators: {}, runner, stateRoot: env.stateRoot, runId: "report" });
    const state = await loadRunState(report.stateDir);
    expect(refreshes(state)[0]).toMatchObject({ rebase: false, moved: false, behind: true, incomingTotal: 1, base: env.first });
    expect(state.runBase).toBeUndefined();
    expect(await git(report.worktreePath, "rev-parse", "HEAD")).toBe(env.first);
  });

  it("records a fetch that fails as the record's error, moving nothing", async () => {
    const env = await makeEnv();
    const { plugin } = graph([{ stageId: "s", rebase: true }]);
    const runner = createScriptedRunner({
      jobs: [async (_job, ctx) => {
        await writeFile(path.join(ctx.worktreePath, "calc.go"), CHANGED_CALC);
        await rm(env.upstream, { recursive: true, force: true });
        return { status: "ok", summary: "changed" };
      }],
    });
    const report = await createController().run({ taskPath: env.taskPath, plugin, validators: {}, runner, stateRoot: env.stateRoot, runId: "unreachable" });
    const record = refreshes(await loadRunState(report.stateDir))[0]!;
    expect(record).toMatchObject({ moved: false, base: env.first, head: env.first, remote: "origin", branch: "main" });
    expect(record.error).toMatch(/cannot fetch main from remote origin/);
  });

  it("finishes a move a crash interrupted when the run resumes", async () => {
    const env = await makeEnv();
    const { plugin } = graph([{ stageId: "s", rebase: true }]);
    const runner = createScriptedRunner({
      jobs: [async (_job, ctx) => {
        await writeFile(path.join(ctx.worktreePath, "calc.go"), CHANGED_CALC);
        await commit(env.upstream, { "mul.go": "package calc\n" }, "upstream: mul");
        return { status: "ok", summary: "changed" };
      }],
    });
    const controller = createController();
    const report = await controller.run({ taskPath: env.taskPath, plugin, validators: {}, runner, stateRoot: env.stateRoot, runId: "crash" });
    const head = await git(env.upstream, "rev-parse", "HEAD");
    // Rewind to the moment after the journal was saved and the branch moved, before the files were written.
    const state = await loadRunState(report.stateDir);
    const moveRecord = refreshes(state)[0]!;
    const fromTree = await git(report.worktreePath, "rev-parse", `${env.first}^{tree}`);
    // The merged tree, as the move planned it: the new base with the change on it.
    const index = { ...process.env, GIT_INDEX_FILE: path.join(env.dir, "merged-index") };
    await execFileAsync("git", ["read-tree", "HEAD"], { cwd: report.worktreePath, env: index });
    await execFileAsync("git", ["add", "-A", "--", "."], { cwd: report.worktreePath, env: index });
    const mergedTree = (await execFileAsync("git", ["write-tree"], { cwd: report.worktreePath, env: index })).stdout.trim();
    await git(report.worktreePath, "reset", "-q", "--hard", env.first);
    await git(report.worktreePath, "update-ref", `refs/heads/${state.worktreeBranch}`, head);
    const { runBase: _moved, ...before } = state;
    void _moved;
    await saveRunState({
      ...before,
      evidence: state.evidence.filter((e) => (e.payload as { schema?: string }).schema !== BASE_REFRESH_SCHEMA),
      pendingBaseMove: { from: env.first, to: head, branchTip: env.first, fromTree, mergedTree, record: moveRecord },
    });
    const resumed = await controller.resume({ runRef: report.stateDir, plugin, validators: {}, runner: createScriptedRunner({ jobs: [] }) });
    expect(resumed, `${resumed.stopReason}: ${resumed.blocker}`).toMatchObject({ status: "stopped", stopReason: "done" });
    const after = await loadRunState(report.stateDir);
    expect(after.pendingBaseMove).toBeUndefined();
    expect(after.runBase).toMatchObject({ commit: head });
    expect(refreshes(after)).toHaveLength(1);
    expect(await git(report.worktreePath, "rev-parse", "HEAD")).toBe(head);
    expect(await readFile(path.join(report.worktreePath, "mul.go"), "utf8")).toBe("package calc\n");
    expect(await readFile(path.join(report.worktreePath, "calc.go"), "utf8")).toBe(CHANGED_CALC);
  });

  it("fetches any ref of the remote read-only, into a controller-owned tracking ref (a forge's pull request head, say)", async () => {
    const env = await makeEnv();
    // A commit no branch holds, served under a ref of its own, as a forge serves a fork's pull request head.
    await git(env.upstream, "checkout", "-q", "-b", "fork-work");
    const head = await commit(env.upstream, { "fork.go": "package calc\n" }, "from a fork");
    await git(env.upstream, "update-ref", "refs/pull/7/head", head);
    await git(env.upstream, "checkout", "-q", "main");
    await git(env.upstream, "branch", "-q", "-D", "fork-work");
    const { plugin } = graph([{ stageId: "s", ref: "refs/pull/7/head" }]);
    const report = await createController().run({ taskPath: env.taskPath, plugin, validators: {}, runner: changing({ "calc.go": CHANGED_CALC }), stateRoot: env.stateRoot, runId: "byref" });
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "stopped", stopReason: "done" });
    const state = await loadRunState(report.stateDir);
    const [record] = refreshes(state);
    expect(record).toMatchObject({ schema: BASE_REFRESH_SCHEMA, stageId: "s", source: "remote", remote: "origin", ref: "refs/pull/7/head", head, previous: env.first, base: env.first, rebase: false, moved: false, behind: true });
    expect(record).not.toHaveProperty("branch");
    expect(record!.error).toBeUndefined();
    // The object is in the clone under the controller's own ref; the clone's branches and remote-tracking refs are untouched.
    expect(await git(env.clone, "rev-parse", "refs/graphloom/fetched/origin/pull/7/head")).toBe(head);
    expect(await git(env.clone, "rev-parse", "refs/remotes/origin/main")).toBe(env.first);
    expect(await git(env.clone, "for-each-ref", "--format=%(refname)", "refs/remotes/origin")).not.toContain("pull");
    // The run's base did not move, and the worktree still holds only the run's change.
    expect(state.runBase).toBeUndefined();
    expect(await git(report.worktreePath, "rev-parse", "HEAD")).toBe(env.first);
  });

  it("records a ref the remote does not serve as an error, without moving or falling back to a branch", async () => {
    const env = await makeEnv();
    const { plugin } = graph([{ stageId: "s", ref: "refs/pull/99/head" }]);
    const report = await createController().run({ taskPath: env.taskPath, plugin, validators: {}, runner: changing({ "calc.go": CHANGED_CALC }), stateRoot: env.stateRoot, runId: "noref" });
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "stopped", stopReason: "done" });
    const [record] = refreshes(await loadRunState(report.stateDir));
    expect(record).toMatchObject({ source: "remote", remote: "origin", ref: "refs/pull/99/head", head: env.first, base: env.first, moved: false });
    expect(record).not.toHaveProperty("branch");
    expect(record!.error).toMatch(/cannot fetch refs\/pull\/99\/head from remote origin/);
  });

  it("is a graph action: the supervisor's proposals never name it", async () => {
    const { assertGraphAction } = await import("@graphloom/sdk");
    expect(() => assertGraphAction({ type: "refresh_base", refreshBase: { stageId: "s", branch: "--upload-pack=x" } })).toThrow(/refreshBase.branch/);
    expect(() => assertGraphAction({ type: "refresh_base", refreshBase: { stageId: "s", rebase: "yes" } })).toThrow(/refreshBase.rebase must be boolean/);
    expect(() => assertGraphAction({ type: "refresh_base", refreshBase: { stageId: "s", extra: 1 } })).toThrow(/unknown field extra/);
    expect(assertGraphAction({ type: "refresh_base", refreshBase: { stageId: "s", branch: "release/1.2", rebase: true } })).toBeDefined();
    expect(assertGraphAction({ type: "refresh_base", refreshBase: { stageId: "s", ref: "refs/pull/12/head" } })).toBeDefined();
    for (const ref of ["pull/12/head", "refs/", "refs/pull/12/head/", "refs/a..b", "refs//x", "refs/x.lock", "--upload-pack=x", "refs/pull/1 2/head"]) {
      expect(() => assertGraphAction({ type: "refresh_base", refreshBase: { stageId: "s", ref } }), ref).toThrow(/refreshBase.ref/);
    }
    expect(() => assertGraphAction({ type: "refresh_base", refreshBase: { stageId: "s", ref: "refs/pull/1/head", branch: "main" } })).toThrow(/a branch or a ref, not both/);
    expect(() => assertGraphAction({ type: "refresh_base", refreshBase: { stageId: "s", ref: "refs/pull/1/head", rebase: true } })).toThrow(/read only/);
  });
});
