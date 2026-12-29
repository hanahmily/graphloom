// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The hub maintenance WRITE executors (hub-archive, hub-purge, docker-remove) against a REAL hub
 * (serveHub with a synthetic driver) in a temporary directory, not the package's fake: a real archive
 * and purge, a stale `expectUpdatedAt`, a retry, the hub's own purge refusals and the run lookup of a
 * container. Docker is the package's fake script; the real Docker and the operator's hub are never touched.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HubSubmission } from "@graphloom/sdk";
import { HUB_SOCKET_ENV } from "@graphloom/executor-hub-maintenance";
import { executors } from "@graphloom/executor-hub-maintenance/executors";
import { writeFakeDockerContainers } from "@graphloom/executor-hub-maintenance/testing";
import { hubRequest } from "../src/hub-client.js";
import { fakeInput, socketEnvironment } from "./hub-test-env.js";

const execFileAsync = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await execFileAsync("git", args, { cwd })).stdout.trim();
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  while (cleanups.length) await cleanups.pop()!();
});

const ctx = { runId: "janitor-run", operationId: "op", generation: 1, worktreePath: "/nonexistent", artifactDir: "/nonexistent" };
type Result = { status: string; evidence: Array<{ payload: { hubMaintenance: Record<string, any> } }> };

function call(op: string, input: unknown, runId = ctx.runId): Promise<Record<string, any>> {
  const executor = executors.find((candidate) => candidate.id === `graphloom.hub-maintenance/${op}`)!;
  return (executor.execute as (input: unknown, context: typeof ctx) => Promise<unknown>)(input, { ...ctx, runId }).then((result) => {
    const done = result as Result;
    expect(done.status).toBe("ok");
    return done.evidence[0]!.payload.hubMaintenance;
  });
}
const outcomes = (out: Record<string, any>): Record<string, string> => Object.fromEntries(out["items"].map((item: any) => [item.id, item.outcome]));

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  cleanups.push(async () => {
    await execFileAsync("chmod", ["-R", "u+w", dir]).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

async function makeRepo(): Promise<string> {
  const repo = path.join(await tempDir("gl-hm-writes-repo-"), "repo");
  await mkdir(repo);
  await git(repo, "init", "-q");
  await git(repo, "config", "user.email", "test@example.com");
  await git(repo, "config", "user.name", "Test");
  await writeFile(path.join(repo, "README.md"), "repo\n");
  await git(repo, "add", "README.md");
  await git(repo, "commit", "-q", "-m", "init");
  return repo;
}

/** A hub with no run slots (submissions stay queued until canceled), one repository, and the executors pointed at its socket. */
async function realHub() {
  const repo = await makeRepo();
  const home = await tempDir("gl-hm-writes-home-");
  const env = await socketEnvironment(cleanups, 0, undefined, (file) => ({ ...fakeInput(file), repoPath: repo }), undefined, undefined, { installHomes: [home] });
  cleanups.push(async () => { await execFileAsync("chmod", ["-R", "u+w", env.directory]).catch(() => undefined); });
  vi.stubEnv(HUB_SOCKET_ENV, env.socket);
  return { ...env, repo, home };
}

type Hub = Awaited<ReturnType<typeof realHub>>;

const submit = (hub: Hub, key: string) => hubRequest<HubSubmission>("POST", "/v1/submissions", { taskPath: `/tasks/${key}.yaml`, key }, hub.socket);
const detail = (hub: Hub, id: string) => hubRequest<HubSubmission>("GET", `/v1/submissions/${id}`, undefined, hub.socket);
const settled = async (hub: Hub, key: string): Promise<HubSubmission> => {
  const queued = await submit(hub, key);
  await hubRequest("POST", `/v1/submissions/${queued.id}/cancel`, {}, hub.socket);
  return detail(hub, queued.id);
};
const planned = (item: HubSubmission) => ({ id: item.id, expectState: item.state as "canceled", expectUpdatedAt: item.updatedAt });

/** What a hub run leaves, as hub-purge.test.ts builds it: state, binding, a worktree and branch the repository records, an ownership record. */
async function runFiles(hub: Hub, item: HubSubmission) {
  const stateDir = path.join(hub.directory, "runs", item.runId);
  await mkdir(stateDir, { recursive: true });
  const worktreePath = path.join(hub.repo, "graphloom", item.runId);
  const branch = `graphloom/${item.runId}`;
  await git(hub.repo, "worktree", "add", "-q", "-b", branch, worktreePath);
  await git(hub.repo, "config", `branch.${branch}.graphloomStateDir`, stateDir);
  await writeFile(path.join(stateDir, "state.json"), JSON.stringify({ runId: item.runId, status: "canceled", intake: { repoPath: hub.repo, pinnedHead: await git(hub.repo, "rev-parse", "HEAD") }, worktreePath, worktreeBranch: branch, install: { version: "0.1.0", root: path.join(hub.home, "versions", "0.1.0") } }));
  await writeFile(path.join(stateDir, "managed-run.json"), JSON.stringify({ protocolVersion: 1, hubId: "h-test", hubStateDir: hub.directory, submissionId: item.id, runId: item.runId, generation: 1, launchId: "l-test" }));
  await writeFile(path.join(stateDir, "log.txt"), "x".repeat(32 * 1024));
  return { stateDir, worktreePath, branch };
}

describe("hub-archive against a real hub", () => {
  it("archives terminal drained submissions, refuses a stale or changed one, and a retry is `already`", async () => {
    const hub = await realHub();
    const a = await settled(hub, "a");
    const b = await settled(hub, "b");
    const own = await settled(hub, "own");
    const queued = await submit(hub, "q");
    // What the plan saw of `c`: it was queued; it has been canceled since (a different state and updatedAt).
    const c = await submit(hub, "c");
    const seenOfC = { id: c.id, expectState: "canceled" as const, expectUpdatedAt: c.updatedAt };
    await hubRequest("POST", `/v1/submissions/${c.id}/cancel`, {}, hub.socket);
    expect((await detail(hub, c.id)).updatedAt === c.updatedAt).toBe(false);

    const first = await call("hub-archive", {
      items: [planned(a), { ...planned(b), expectUpdatedAt: new Date(Date.parse(b.updatedAt) - 1000).toISOString() }, planned(own), { id: queued.id, expectState: "canceled", expectUpdatedAt: queued.updatedAt }, { id: "s-missing", expectState: "failed", expectUpdatedAt: a.updatedAt }, seenOfC],
    }, own.runId);
    expect(outcomes(first)).toEqual({ [a.id]: "archived", [b.id]: "refused", [own.id]: "refused", [queued.id]: "refused", "s-missing": "refused", [c.id]: "refused" });
    // `c` was canceled after the plan: its updatedAt differs, so it is refused whatever the state.
    expect(first["items"].find((i: any) => i.id === c.id)).toMatchObject({ outcome: "refused", reason: expect.stringMatching(/changed since the plan/) });
    expect(first["items"].find((i: any) => i.id === b.id).reason).toMatch(/changed since the plan/);
    expect(first["items"].find((i: any) => i.id === own.id).reason).toMatch(/own run/);
    expect(first["items"].find((i: any) => i.id === queued.id).reason).toMatch(/not terminal/);
    expect(first["counts"]).toEqual({ archived: 1, already: 0, refused: 5, timedOut: 0, failed: 0, notAttempted: 0 });

    // The real hub: only `a` left the queue.
    expect(hub.service.hub.archivedSubmission(a.id)).toBeDefined();
    for (const kept of [b, own, queued, c]) expect(hub.service.hub.archivedSubmission(kept.id)).toBeUndefined();
    expect(hub.service.hub.archived().map((entry) => entry.id)).toEqual([a.id]);

    // A retry archives nothing twice.
    const again = await call("hub-archive", { items: [planned(a)] });
    expect(outcomes(again)).toEqual({ [a.id]: "already" });
    expect(hub.service.hub.archived()).toHaveLength(1);

    // The same call, with the up-to-date plan, now archives the rest that are terminal.
    const rest = await call("hub-archive", { items: [planned(b), planned(await detail(hub, c.id))] });
    expect(outcomes(rest)).toEqual({ [b.id]: "archived", [c.id]: "archived" });
    expect(hub.service.hub.archived().map((entry) => entry.id).sort()).toEqual([a.id, b.id, c.id].sort());
  });
});

describe("hub-purge against a real hub", () => {
  it("purges a clean archived run's files, never forces (a dirty worktree is the hub's refusal), honours the cutoff, and a retry is `already`", async () => {
    const hub = await realHub();
    const clean = await settled(hub, "clean");
    const dirty = await settled(hub, "dirty");
    const recent = await settled(hub, "recent");
    const live = await settled(hub, "live");
    const archived = await call("hub-archive", { items: [planned(clean), planned(dirty), planned(recent)] });
    expect(archived["counts"].archived).toBe(3);
    const cleanFiles = await runFiles(hub, clean);
    const dirtyFiles = await runFiles(hub, dirty);
    const recentFiles = await runFiles(hub, recent);
    await writeFile(path.join(dirtyFiles.worktreePath, "notes.txt"), "uncommitted work\n");
    const archivedAt = (id: string) => hub.service.hub.archived().find((entry) => entry.id === id)!.archivedAt;
    const cutoff = new Date(Date.parse(archivedAt(clean.id)) + 60_000).toISOString();

    const out = await call("hub-purge", {
      items: [
        { id: clean.id, archivedBefore: cutoff },
        { id: dirty.id, archivedBefore: cutoff },
        { id: recent.id, archivedBefore: archivedAt(recent.id) },
        { id: live.id, archivedBefore: cutoff },
        { id: "s-unknown", archivedBefore: cutoff },
      ],
    });
    expect(outcomes(out)).toEqual({ [clean.id]: "purged", [dirty.id]: "refused", [recent.id]: "refused", [live.id]: "refused", "s-unknown": "refused" });
    // The hub's own refusal of uncommitted changes, surfaced as the item's outcome (no force was sent, so it stands).
    expect(out["items"].find((i: any) => i.id === dirty.id).reason).toContain("its worktree has uncommitted changes");
    expect(out["items"].find((i: any) => i.id === recent.id).reason).toMatch(/not before the plan's cutoff/);
    expect(out["items"].find((i: any) => i.id === clean.id)).toMatchObject({ bytes: expect.any(Number), purgedAt: expect.any(String) });
    expect(out["bytesFreed"]).toBeGreaterThan(0);

    expect(existsSync(cleanFiles.stateDir) || existsSync(cleanFiles.worktreePath)).toBe(false);
    expect(await git(hub.repo, "branch", "--list", cleanFiles.branch)).toBe("");
    for (const kept of [dirtyFiles, recentFiles]) expect(existsSync(kept.stateDir) && existsSync(kept.worktreePath)).toBe(true);
    expect(await readFile(path.join(dirtyFiles.worktreePath, "notes.txt"), "utf8")).toBe("uncommitted work\n");
    const index = new Map(hub.service.hub.archived().map((entry) => [entry.id, entry.purgedAt]));
    expect(index.get(clean.id)).toBeDefined();
    expect(index.get(dirty.id)).toBeUndefined();
    expect(index.get(recent.id)).toBeUndefined();

    const again = await call("hub-purge", { items: [{ id: clean.id, archivedBefore: cutoff }] });
    expect(outcomes(again)).toEqual({ [clean.id]: "already" });
  });
});

/** Drops the oldest `n` entries of the hub's archive index, as archiving past its 5,000 entries does. */
function evict(hub: Hub, n: number): void {
  const index = (hub.service.hub as unknown as { archiveIndex: { entries: unknown[] } }).archiveIndex;
  index.entries = index.entries.slice(n);
}

describe("runs the hub's archive index dropped, and refused purges, against a real hub", () => {
  it("finds, previews and purges a dropped run by its age, never before the cutoff, and then has nothing left of it", async () => {
    const hub = await realHub();
    const [dropped, kept] = [await settled(hub, "dropped"), await settled(hub, "kept")];
    await call("hub-archive", { items: [planned(dropped), planned(kept)] });
    const [files, keptFiles] = [await runFiles(hub, dropped), await runFiles(hub, kept)];
    evict(hub, 1);
    const cutoff = new Date(Date.now() + 60_000).toISOString();
    const list = await call("run-inventory", { scope: "archived", before: cutoff, unindexed: true });
    expect(list["entries"]).toEqual([expect.objectContaining({ id: dropped.id, runId: dropped.runId, state: "unknown", unindexed: true }), expect.objectContaining({ id: kept.id, state: "canceled" })]);
    expect(list["unpurged"]).toEqual({ total: 2, refused: 0, reasons: [], unindexed: 1 });
    const archivedAt = list["entries"][0].archivedAt as string;
    expect((await call("run-inventory", { scope: "archived", before: archivedAt, unindexed: true }))["entries"]).toEqual([]);

    const early = await call("hub-purge", { items: [{ id: dropped.id, archivedBefore: archivedAt }] });
    expect(outcomes(early)).toEqual({ [dropped.id]: "refused" });
    expect(existsSync(files.stateDir)).toBe(true);
    expect(outcomes(await call("hub-purge-preview", { ids: [dropped.id] }))).toEqual({ [dropped.id]: "would-remove" });
    const out = await call("hub-purge", { items: [{ id: dropped.id, archivedBefore: cutoff }] });
    expect(outcomes(out)).toEqual({ [dropped.id]: "purged" });
    expect(existsSync(files.stateDir) || existsSync(files.worktreePath)).toBe(false);
    expect(existsSync(keptFiles.stateDir)).toBe(true);
    expect((await call("run-inventory", { scope: "archived", before: cutoff, unindexed: true }))["unpurged"]).toEqual({ total: 1, refused: 0, reasons: [], unindexed: 0 });
  });

  it("remembers what the hub refused, so the others can be asked for alone, until the hub would purge it", async () => {
    const hub = await realHub();
    const [dirty, clean] = [await settled(hub, "dirty"), await settled(hub, "clean")];
    await call("hub-archive", { items: [planned(dirty), planned(clean)] });
    const files = await runFiles(hub, dirty);
    await runFiles(hub, clean);
    const note = path.join(files.worktreePath, "notes.txt");
    await writeFile(note, "uncommitted work\n");
    const before = new Date(Date.now() + 60_000).toISOString();
    const names = async (purgeRefused: boolean) => (await call("run-inventory", { scope: "archived", before, purgeRefused }))["entries"].map((e: { id: string }) => e.id);
    expect(await names(false)).toEqual([dirty.id, clean.id]);
    await call("hub-purge-preview", { ids: [dirty.id, clean.id] });
    expect(await names(false)).toEqual([clean.id]);
    expect(await names(true)).toEqual([dirty.id]);
    expect(existsSync(note)).toBe(true);
    expect((await call("run-inventory", { scope: "archived", before, purgeRefused: false }))["unpurged"]).toMatchObject({ total: 2, refused: 1, reasons: [{ reason: "its worktree has uncommitted changes and the run did not succeed", count: 1 }] });
    // Looking at what a forced purge would remove is not the hub agreeing to an unforced one.
    await hubRequest("POST", `/v1/submissions/${dirty.id}/purge`, { dryRun: true, force: true }, hub.socket);
    expect(await names(true)).toEqual([dirty.id]);
    await rm(note);
    await call("hub-purge-preview", { ids: [dirty.id] });
    expect(await names(false)).toEqual([dirty.id, clean.id]);
  });
});

describe("docker-remove against a real hub", () => {
  it("removes only stopped GraphLoom containers whose run the hub holds as terminal (queued or archived, purged or not), through the fake docker", async () => {
    const hub = await realHub();
    const liveDone = await settled(hub, "live-done");
    const archivedDone = await settled(hub, "archived-done");
    const purgedDone = await settled(hub, "purged-done");
    const running = await submit(hub, "still-queued");
    expect((await call("hub-archive", { items: [planned(archivedDone), planned(purgedDone)] }))["counts"].archived).toBe(2);
    await runFiles(hub, purgedDone);
    expect((await call("hub-purge", { items: [{ id: purgedDone.id, archivedBefore: new Date(Date.now() + 60_000).toISOString() }] }))["counts"].purged).toBe(1);

    const label = (run: string) => ({ "graphloom.run": run, "graphloom.op": "op" });
    const containers = [
      { id: "c1".padEnd(12, "0"), name: "gl-live-done", status: "exited" as const, labels: label(liveDone.runId) },
      { id: "c2".padEnd(12, "0"), name: "gl-archived", status: "exited" as const, labels: label(archivedDone.runId) },
      { id: "c3".padEnd(12, "0"), name: "gl-purged", status: "dead" as const, labels: label(purgedDone.runId) },
      { id: "c4".padEnd(12, "0"), name: "gl-queued", status: "exited" as const, labels: label(running.runId) },
      { id: "c5".padEnd(12, "0"), name: "gl-stranger", status: "exited" as const, labels: label("run-of-another-hub") },
      { id: "c6".padEnd(12, "0"), name: "gl-running", status: "running" as const, labels: label(liveDone.runId) },
      { id: "c7".padEnd(12, "0"), name: "plain", status: "exited" as const },
    ];
    const docker = await writeFakeDockerContainers(containers);
    cleanups.push(() => docker.close());
    vi.stubEnv("PATH", `${docker.dir}:${process.env.PATH}`);

    const out = await call("docker-remove", { ids: containers.map((c) => c.name) });
    expect(outcomes(out)).toEqual({
      "gl-live-done": "removed", "gl-archived": "removed", "gl-purged": "removed",
      "gl-queued": "refused", "gl-stranger": "refused", "gl-running": "refused", plain: "refused",
    });
    expect(out["counts"]).toEqual({ removed: 3, already: 0, refused: 4, timedOut: 0, failed: 0, notAttempted: 0 });
    const log = (await readFile(docker.calls, "utf8")).split("\n").filter(Boolean);
    expect(log.filter((line) => line.startsWith("rm "))).toEqual(["rm -v " + containers[0]!.id, "rm -v " + containers[1]!.id, "rm -v " + containers[2]!.id]);
    expect(log.join("\n")).not.toMatch(/ -f|--force/);

    const again = await call("docker-remove", { ids: ["gl-live-done", "gl-archived"] });
    expect(outcomes(again)).toEqual({ "gl-live-done": "already", "gl-archived": "already" });
  });
});
