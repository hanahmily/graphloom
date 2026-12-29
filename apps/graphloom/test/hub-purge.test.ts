// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * `hub purge` (docs/design-run-hub.md §4.3) on a temporary hub with a synthetic
 * driver: archived submissions' run directories, worktrees, branches and ownership
 * records go; the archive entry stays, marked purged; live submissions and other
 * hubs' runs are refused. Every path is under a temporary directory.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HubPurgeReport, HubStatus, HubSubmission } from "@graphloom/sdk";
import { createPrivateRepository, PRIVATE_REPOSITORY_COMMIT } from "@graphloom/controller";
import { hubCommand } from "../src/hub-cli.js";
import { purgeRunFiles, treeBytes } from "../src/hub-purge.js";
import type { Runner } from "@graphloom/runner";
import { hubRequest } from "../src/hub-client.js";
import { fakeInput, socketEnvironment } from "./hub-test-env.js";

const execFileAsync = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await execFileAsync("git", args, { cwd })).stdout.trim();
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { vi.restoreAllMocks(); while (cleanups.length) await cleanups.pop()!(); });

async function invoke(args: string[]) {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const code = await hubCommand(args);
    return { code, out: log.mock.calls.map((call) => call.join(" ")).join("\n"), err: error.mock.calls.map((call) => call.join(" ")).join("\n") };
  } finally { log.mockRestore(); error.mockRestore(); }
}

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  cleanups.push(async () => {
    // Read-only module caches a failed test left behind must not leak the directory.
    await execFileAsync("chmod", ["-R", "u+w", dir]).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

async function makeRepo(): Promise<string> {
  const repo = path.join(await tempDir("gl-hub-purge-repo-"), "repo");
  await mkdir(repo);
  await git(repo, "init", "-q");
  await git(repo, "config", "user.email", "test@example.com");
  await git(repo, "config", "user.name", "Test");
  await writeFile(path.join(repo, "README.md"), "repo\n");
  await git(repo, "add", "README.md");
  await git(repo, "commit", "-q", "-m", "init");
  return repo;
}

/** A hub with one repository; its submissions' runs are made by `runFor`. */
async function purgeHub(limit = 3) {
  const repo = await makeRepo();
  const home = await tempDir("gl-hub-purge-home-");
  const env = await socketEnvironment(cleanups, limit, undefined, (file) => ({ ...fakeInput(file), repoPath: repo }), undefined, undefined, { installHomes: [home] });
  // Runs left unpurged keep read-only module caches; make them removable before the hub directory goes.
  cleanups.push(async () => { await execFileAsync("chmod", ["-R", "u+w", env.directory]).catch(() => undefined); });
  return { ...env, repo, home };
}

/**
 * What a hub run leaves: state, binding, a read-only Go module cache in scratch, a
 * worktree and branch the repository records for the state directory, and the
 * installed owner's ownership record.
 */
async function runFor(hub: { directory: string; repo: string; home: string }, submission: HubSubmission, binding: { hubStateDir?: string; submissionId?: string } = {}) {
  const stateDir = path.join(hub.directory, "runs", submission.runId);
  await mkdir(stateDir, { recursive: true });
  const worktreePath = path.join(hub.repo, "graphloom", submission.runId);
  const branch = `graphloom/${submission.runId}`;
  await git(hub.repo, "worktree", "add", "-q", "-b", branch, worktreePath);
  await git(hub.repo, "config", `branch.${branch}.graphloomStateDir`, stateDir);
  const root = path.join(hub.home, "versions", "0.1.0");
  await writeFile(path.join(stateDir, "state.json"), JSON.stringify({ runId: submission.runId, status: "succeeded", intake: { repoPath: hub.repo, pinnedHead: await git(hub.repo, "rev-parse", "HEAD") }, worktreePath, worktreeBranch: branch, install: { version: "0.1.0", root } }));
  await writeFile(path.join(stateDir, "managed-run.json"), JSON.stringify({ protocolVersion: 1, hubId: "h-test", hubStateDir: binding.hubStateDir ?? hub.directory, submissionId: binding.submissionId ?? submission.id, runId: submission.runId, generation: 1, launchId: "l-test" }));
  await writeFile(path.join(stateDir, "agent-session.jsonl"), "x".repeat(64 * 1024));
  const cache = path.join(stateDir, "scratch", "go", "mod", "example.com", "m@v1.0.0");
  await mkdir(cache, { recursive: true });
  await writeFile(path.join(cache, "go.mod"), "module example.com/m\n");
  await chmod(cache, 0o555);
  await chmod(path.dirname(cache), 0o555);
  await mkdir(path.join(hub.home, "runs"), { recursive: true });
  const record = path.join(hub.home, "runs", `${submission.runId}.json`);
  await writeFile(record, JSON.stringify({ version: "0.1.0", stateDir, plugin: path.join(hub.directory, "submissions", submission.id, "plugins", "hello") }));
  return { stateDir, worktreePath, branch, record };
}

async function finishedAndArchived(hub: Awaited<ReturnType<typeof purgeHub>>, key: string, body: Record<string, unknown> = {}): Promise<HubSubmission> {
  const item = await hubRequest<HubSubmission>("POST", "/v1/submissions", { taskPath: `/tasks/${key}.yaml`, key, ...body }, hub.socket);
  await hub.service.hub.tick();
  hub.driver.complete(hub.service.hub.inspect(item.id));
  await hub.service.hub.tick();
  expect(hub.service.hub.inspect(item.id).state).toBe("succeeded");
  await hubRequest("POST", `/v1/submissions/${item.id}/archive`, {}, hub.socket);
  return item;
}

/** Every file under a directory, by relative path, with its bytes. */
async function stateContents(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else out[path.relative(dir, full)] = await readFile(full, "latin1").catch(() => "(unreadable)");
    }
  };
  await walk(dir);
  return out;
}

const purge = (socket: string, id: string, body: Record<string, unknown> = {}) => hubRequest<HubPurgeReport>("POST", `/v1/submissions/${encodeURIComponent(id)}/purge`, body, socket);

describe("hub purge", () => {
  it("removes an archived run's directory, worktree, branch and ownership record, and keeps its entry marked purged", async () => {
    const hub = await purgeHub();
    const item = await finishedAndArchived(hub, "fix-widgets-1");
    const run = await runFor(hub, item);

    const dry = await purge(hub.socket, item.id, { dryRun: true });
    expect(dry).toMatchObject({ id: item.id, runId: item.runId, stateDir: run.stateDir, worktreePath: run.worktreePath, branch: run.branch, dryRun: true });
    expect(dry.bytes).toBeGreaterThanOrEqual(64 * 1024);
    expect(existsSync(run.stateDir) && existsSync(run.worktreePath) && existsSync(run.record)).toBe(true);
    expect(hub.service.hub.archived()[0]!.purgedAt).toBeUndefined();

    const report = await purge(hub.socket, item.runId);
    expect(report).toMatchObject({ id: item.id, runId: item.runId, bytes: dry.bytes, ownershipRecords: [run.record], purgedAt: expect.any(String) });
    expect(existsSync(run.stateDir)).toBe(false);
    expect(existsSync(run.worktreePath)).toBe(false);
    expect(existsSync(run.record)).toBe(false);
    expect(await git(hub.repo, "branch", "--list", "graphloom/*")).toBe("");
    expect(await git(hub.repo, "worktree", "list")).not.toContain(run.worktreePath);
    expect(existsSync(path.join(hub.repo, "README.md"))).toBe(true);

    // The entry stays (ids, key, verdict, times), marked purged; list and inspect say so.
    const [entry] = hub.service.hub.archived();
    expect(entry).toMatchObject({ id: item.id, runId: item.runId, key: "fix-widgets-1", state: "succeeded", purgedAt: report.purgedAt });
    const index = JSON.parse(await readFile(path.join(hub.directory, "archive-index.json"), "utf8")) as { entries: Array<{ purgedAt?: string }> };
    expect(index.entries[0]!.purgedAt).toBe(report.purgedAt);
    const listed = await invoke(["list", "--archived", "--socket", hub.socket]);
    expect(listed.out).toContain(`${item.id}  succeeded (archived, purged)`);
    await expect(hubRequest("GET", `/v1/submissions/${item.id}/snapshot`, undefined, hub.socket)).rejects.toMatchObject({ status: 410, message: expect.stringContaining(`is archived and its run files were purged at ${report.purgedAt}`) });
    const inspected = invoke(["inspect", item.id, "--socket", hub.socket]);
    await expect(inspected).rejects.toThrow("its run files were purged");

    // Idempotent: a repeat finds nothing to remove and keeps the first time.
    expect(await purge(hub.socket, item.id)).toMatchObject({ id: item.id, alreadyPurged: true, bytes: 0, purgedAt: report.purgedAt });
  });

  it("refuses a live submission, an unknown one, and a run another hub or submission owns", async () => {
    const hub = await purgeHub(0);
    const queued = await hubRequest<HubSubmission>("POST", "/v1/submissions", { taskPath: "/tasks/q.yaml", key: "queued" }, hub.socket);
    await expect(purge(hub.socket, queued.id)).rejects.toMatchObject({ status: 409, message: `submission ${queued.id} is queued, not archived: hub purge removes only archived submissions' run files; cancel it or let it finish, then archive it` });
    await hubRequest("POST", `/v1/submissions/${queued.id}/cancel`, {}, hub.socket);
    await expect(purge(hub.socket, queued.id)).rejects.toThrow(`archive it first (graphloom hub archive ${queued.id})`);
    await expect(purge(hub.socket, "s-unknown")).rejects.toMatchObject({ status: 404 });
    // An archived inspect that was not purged says where its run is.
    await hubRequest("POST", `/v1/submissions/${queued.id}/archive`, {}, hub.socket);
    await expect(hubRequest("GET", `/v1/submissions/${queued.id}`, undefined, hub.socket)).rejects.toThrow(`submission ${queued.id} is archived; its run stays at`);

    const other = await tempDir("gl-hub-purge-other-");
    const run = await runFor(hub, queued, { hubStateDir: other });
    await expect(purge(hub.socket, queued.id)).rejects.toThrow(`it belongs to hub submission ${queued.id} of the hub at ${other}`);
    expect(existsSync(run.stateDir) && existsSync(run.worktreePath) && existsSync(run.record)).toBe(true);
    expect(hub.service.hub.archived()[0]!.purgedAt).toBeUndefined();
    await expect(purge(hub.socket, queued.id, { dryRun: "yes" })).rejects.toMatchObject({ status: 400 });
  });

  it("refuses uncommitted worktree changes without force, then purges on a retry with force", async () => {
    const hub = await purgeHub();
    const item = await finishedAndArchived(hub, "dirty");
    const run = await runFor(hub, item);
    await writeFile(path.join(run.worktreePath, "notes.txt"), "work\n");
    await expect(purge(hub.socket, item.id)).rejects.toThrow(`cannot delete run ${item.runId}: its worktree has uncommitted changes and the run recorded no digest of its own (notes.txt); pass force to discard them`);
    expect(existsSync(run.stateDir) && existsSync(run.worktreePath)).toBe(true);
    expect(hub.service.hub.archived()[0]!.purgedAt).toBeUndefined();
    const cli = await invoke(["purge", item.id, "--socket", hub.socket]);
    expect(cli.code).toBe(1);
    expect(cli.out).toContain(`refused ${item.id}: cannot delete run ${item.runId}: its worktree has uncommitted changes`);
    expect(cli.out).toContain("Purged 0 submissions (0 B freed), 1 refused.");
    const forced = await invoke(["purge", item.id, "--force", "--socket", hub.socket]);
    expect(forced.code).toBe(0);
    expect(forced.out).toMatch(new RegExp(`^purged ${item.id}  ${item.runId}  \\d`));
    expect(existsSync(run.stateDir) || existsSync(run.worktreePath)).toBe(false);
  });

  it("purges a succeeded run's own uncommitted change without force, and not one somebody edited since", async () => {
    const hub = await purgeHub();
    for (const edited of [false, true]) {
      const item = await finishedAndArchived(hub, edited ? "edited" : "own");
      const run = await runFor(hub, item);
      // As a review leaves it: another commit's files, checked out over the base and staged.
      await writeFile(path.join(run.worktreePath, "README.md"), "under review\n");
      await git(run.worktreePath, "add", "-A");
      const file = path.join(run.stateDir, "state.json");
      // The digest the controller records: each changed path with its file's own.
      const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
      const candidateDigest = sha256(JSON.stringify([["README.md", `file:${sha256("under review\n")}`]]));
      await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), candidateDigest }));
      expect(await purge(hub.socket, item.id, { dryRun: true })).toMatchObject({ id: item.id, worktreePath: run.worktreePath });
      if (!edited) {
        expect(await purge(hub.socket, item.id)).toMatchObject({ id: item.id, purgedAt: expect.any(String) });
        expect(existsSync(run.stateDir) || existsSync(run.worktreePath)).toBe(false);
        continue;
      }
      await writeFile(path.join(run.worktreePath, "README.md"), "my edit\n");
      await expect(purge(hub.socket, item.id)).rejects.toThrow("its worktree has uncommitted changes other than the ones the run recorded (README.md); pass force to discard them");
      expect(await readFile(path.join(run.worktreePath, "README.md"), "utf8")).toBe("my edit\n");
      expect(existsSync(run.stateDir)).toBe(true);
    }
  });

  it("a dry run refuses what the purge would refuse, so a preview never promises a purge the hub will not do", async () => {
    const hub = await purgeHub();
    const item = await finishedAndArchived(hub, "dry-dirty");
    const run = await runFor(hub, item);
    await writeFile(path.join(run.worktreePath, "notes.txt"), "work\n");
    await expect(purge(hub.socket, item.id, { dryRun: true })).rejects.toThrow(`cannot delete run ${item.runId}: its worktree has uncommitted changes and the run recorded no digest of its own (notes.txt); pass force to discard them`);
    // With force the dry run says what a forced purge would remove, and still removes nothing.
    const forced = await purge(hub.socket, item.id, { dryRun: true, force: true });
    expect(forced).toMatchObject({ id: item.id, dryRun: true, worktreePath: run.worktreePath });
    expect(existsSync(run.stateDir) && existsSync(run.worktreePath)).toBe(true);
    expect(hub.service.hub.archived()[0]!.purgedAt).toBeUndefined();
    const cli = await invoke(["purge", item.id, "--dry-run", "--socket", hub.socket]);
    expect(cli.code).toBe(1);
    expect(cli.out).toContain(`refused ${item.id}: cannot delete run ${item.runId}: its worktree has uncommitted changes`);
  });

  it("a dry run of a run whose repository directory is gone says would-purge only because the real purge then succeeds, and recreates nothing", async () => {
    const hub = await purgeHub();
    const item = await finishedAndArchived(hub, "repo-gone");
    const run = await runFor(hub, item);
    const repo = hub.repo;
    await rm(repo, { recursive: true, force: true });
    const dry = await purge(hub.socket, item.id, { dryRun: true });
    expect(dry).toMatchObject({ id: item.id, dryRun: true });
    expect(existsSync(repo)).toBe(false);
    expect(existsSync(run.stateDir)).toBe(true);
    const report = await purge(hub.socket, item.id);
    expect(report).toMatchObject({ id: item.id, purgedAt: expect.any(String) });
    expect(existsSync(run.stateDir)).toBe(false);
    expect(existsSync(repo)).toBe(false);
  });

  it("finishes a purge that failed partway (worktree and state.json gone, files left)", async () => {
    const hub = await purgeHub();
    const item = await finishedAndArchived(hub, "partial");
    const run = await runFor(hub, item);
    // What an interrupted delete leaves: worktree, branch and state.json removed, the rest not.
    await git(hub.repo, "worktree", "remove", "--force", run.worktreePath);
    await git(hub.repo, "branch", "-D", run.branch);
    await rm(path.join(run.stateDir, "state.json"));
    const report = await purge(hub.socket, item.id);
    expect(report).toMatchObject({ id: item.id, ownershipRecords: [run.record], purgedAt: expect.any(String) });
    expect(existsSync(run.stateDir)).toBe(false);
    expect(existsSync(run.record)).toBe(false);
  });

  it("previews and, only with force, removes the recorded worktree of a run that never saved state", async () => {
    const hub = await purgeHub();
    const item = await finishedAndArchived(hub, "stateless");
    const run = await runFor(hub, item);
    await rm(path.join(run.stateDir, "state.json"));
    await writeFile(path.join(run.stateDir, "evidence.txt"), "keep me\n");
    const before = await stateContents(run.stateDir);
    expect(Object.keys(before).length).toBeGreaterThan(1);
    // Without force the dry run refuses; with force it reports; either way every file of the state directory is still there, byte for byte.
    await expect(purge(hub.socket, item.id, { dryRun: true })).rejects.toThrow("pass force to discard it");
    expect(await stateContents(run.stateDir)).toEqual(before);
    const dry = await purge(hub.socket, item.id, { dryRun: true, force: true });
    expect(await stateContents(run.stateDir)).toEqual(before);
    expect(dry).toMatchObject({ worktreePath: run.worktreePath, branch: run.branch, dryRun: true });
    await expect(purge(hub.socket, item.id)).rejects.toThrow(`cannot delete run ${item.runId}: it has no saved state but ${hub.repo} still has its worktree; pass force to discard it`);
    expect(existsSync(run.worktreePath)).toBe(true);
    await purge(hub.socket, item.id, { force: true });
    expect(existsSync(run.stateDir) || existsSync(run.worktreePath)).toBe(false);
    expect(await git(hub.repo, "branch", "--list", "graphloom/*")).toBe("");
  });

  it("purges in bulk only archived, unpurged entries matching the filters, and lists them on a dry run", async () => {
    const hub = await purgeHub();
    const widgets = await finishedAndArchived(hub, "fix-widgets-7");
    const gadgets = await finishedAndArchived(hub, "fix-gadgets-8");
    const rehearsal = await finishedAndArchived(hub, "rehearse-widgets", { rehearsal: { scenario: "happy" } });
    const live = await hubRequest<HubSubmission>("POST", "/v1/submissions", { taskPath: "/tasks/live.yaml", key: "fix-widgets-live" }, hub.socket);
    const runs = new Map([[widgets.id, await runFor(hub, widgets)], [gadgets.id, await runFor(hub, gadgets)], [rehearsal.id, await runFor(hub, rehearsal)]]);
    const common = ["--socket", hub.socket];

    await expect(invoke(["purge", "--key", "widgets", ...common])).rejects.toThrow("--key selects archived submissions: add --archived");
    await expect(invoke(["purge", widgets.id, "--archived", ...common])).rejects.toThrow("not both");
    await expect(invoke(["purge", ...common])).rejects.toThrow("hub purge needs submissions");

    const dry = await invoke(["purge", "--archived", "--key", "widgets", "--dry-run", ...common]);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain(`would purge ${widgets.id}`); expect(dry.out).toContain(`would purge ${rehearsal.id}`);
    expect(dry.out).not.toContain(gadgets.id); expect(dry.out).not.toContain(live.id);
    expect(dry.out).toMatch(/Would purge 2 submissions \(\d/);
    for (const run of runs.values()) expect(existsSync(run.stateDir)).toBe(true);

    expect((await invoke(["purge", "--archived", "--before", "2000-01-01", "--dry-run", ...common])).out).toBe("Would purge 0 submissions (0 B).");
    const onlyRehearsals = JSON.parse((await invoke(["purge", "--archived", "--rehearsal", "--json", ...common])).out) as { results: HubPurgeReport[] };
    expect(onlyRehearsals.results.map((item) => item.id)).toEqual([rehearsal.id]);
    expect(existsSync(runs.get(rehearsal.id)!.stateDir)).toBe(false);
    expect(existsSync(runs.get(widgets.id)!.stateDir)).toBe(true);

    const rest = await invoke(["purge", "--archived", "--key", "widgets", ...common]);
    expect(rest.out).toContain(`purged ${widgets.id}`);
    expect(rest.out).toMatch(/Purged 1 submission \(.+ freed\), 1 already purged\./);
    expect(existsSync(runs.get(widgets.id)!.stateDir)).toBe(false);
    expect(existsSync(runs.get(gadgets.id)!.stateDir)).toBe(true);
    expect(hub.service.hub.inspect(live.id).id).toBe(live.id);
    expect(hub.service.hub.archivedSubmission(live.id)).toBeUndefined();
    const search = await hubRequest<HubStatus>("GET", "/v1/submissions?archived=true", undefined, hub.socket);
    expect(Object.fromEntries((search.archived ?? []).map((entry) => [entry.id, entry.purgedAt !== undefined]))).toEqual({ [widgets.id]: true, [gadgets.id]: false, [rehearsal.id]: true });
  });

  it("purges in bulk by age the runs the archive index dropped too, but not under a filter on what only the index knew", async () => {
    const hub = await purgeHub();
    const dropped = await finishedAndArchived(hub, "dropped-1");
    const kept = await finishedAndArchived(hub, "kept-1");
    const runs = [await runFor(hub, dropped), await runFor(hub, kept)] as const;
    // As archiving past the index's 5,000 entries does.
    const index = (hub.service.hub as unknown as { archiveIndex: { entries: unknown[] } }).archiveIndex;
    index.entries = index.entries.slice(1);
    const common = ["--socket", hub.socket];
    expect((await invoke(["purge", "--archived", "--key", "1", "--dry-run", ...common])).out).not.toContain(dropped.id);
    expect((await invoke(["purge", "--archived", "--before", "2000-01-01", ...common])).out).toBe("Purged 0 submissions (0 B freed).");
    const dry = await invoke(["purge", "--archived", "--before", "0m", "--dry-run", ...common]);
    expect(dry.out).toContain(`would purge ${dropped.id}`);
    expect(dry.out).toContain(`would purge ${kept.id}`);
    expect((await invoke(["purge", "--archived", ...common])).code).toBe(0);
    for (const run of runs) expect(existsSync(run.stateDir) || existsSync(run.worktreePath)).toBe(false);
    expect((await invoke(["purge", "--archived", ...common])).out).toBe("Purged 0 submissions (0 B freed), 1 already purged.");
  });

  it("purges a run of a graph without a repository through its private repository, never the submission's recorded path", async () => {
    const hub = await purgeHub();
    const item = await finishedAndArchived(hub, "survey-1");
    const stateDir = path.join(hub.directory, "runs", item.runId);
    const repository = path.join(stateDir, "repository");
    const worktreePath = path.join(repository, "graphloom", item.runId);
    const branch = `graphloom/${item.runId}`;
    await createPrivateRepository(repository);
    await git(repository, "worktree", "add", "-q", "-b", branch, worktreePath, PRIVATE_REPOSITORY_COMMIT);
    await git(repository, "config", `branch.${branch}.graphloomStateDir`, stateDir);
    await writeFile(path.join(stateDir, "state.json"), JSON.stringify({ runId: item.runId, status: "succeeded", intake: { repoPath: repository, pinnedHead: PRIVATE_REPOSITORY_COMMIT }, worktreePath, worktreeBranch: branch }));
    await writeFile(path.join(stateDir, "managed-run.json"), JSON.stringify({ protocolVersion: 1, hubId: "h-test", hubStateDir: hub.directory, submissionId: item.id, runId: item.runId, generation: 1, launchId: "l-test" }));
    await writeFile(path.join(worktreePath, "report.txt"), "unsaved\n");

    // The worktree is dirty, so a dry run refuses as the purge does; with force it measures what a forced purge would remove.
    await expect(purge(hub.socket, item.id, { dryRun: true })).rejects.toThrow(/uncommitted changes and the run recorded no digest of its own \(report\.txt\)/);
    const dry = await purge(hub.socket, item.id, { dryRun: true, force: true });
    expect(dry).toMatchObject({ stateDir, worktreePath, branch, dryRun: true });
    await expect(purge(hub.socket, item.id)).rejects.toThrow(/uncommitted changes and the run recorded no digest of its own \(report\.txt\)/);
    expect(existsSync(worktreePath)).toBe(true);
    await purge(hub.socket, item.id, { force: true });
    expect(existsSync(stateDir)).toBe(false);
    // The repository the hub recorded for the submission is untouched.
    expect(existsSync(path.join(hub.repo, "README.md"))).toBe(true);
    expect(await git(hub.repo, "branch", "--list", "graphloom/*")).toBe("");
  });

  it("counts a private repository's bytes once: its worktree is already inside the state directory", async () => {
    const hub = await purgeHub();
    const item = await finishedAndArchived(hub, "survey-bytes");
    const stateDir = path.join(hub.directory, "runs", item.runId);
    const repository = path.join(stateDir, "repository");
    const worktreePath = path.join(repository, "graphloom", item.runId);
    const branch = `graphloom/${item.runId}`;
    await createPrivateRepository(repository);
    await git(repository, "worktree", "add", "-q", "-b", branch, worktreePath, PRIVATE_REPOSITORY_COMMIT);
    await git(repository, "config", `branch.${branch}.graphloomStateDir`, stateDir);
    await writeFile(path.join(worktreePath, "big.txt"), "x".repeat(200_000));
    await writeFile(path.join(stateDir, "state.json"), JSON.stringify({ runId: item.runId, status: "succeeded", intake: { repoPath: repository, pinnedHead: PRIVATE_REPOSITORY_COMMIT }, worktreePath, worktreeBranch: branch }));
    const dry = await purge(hub.socket, item.id, { dryRun: true, force: true });
    expect(dry.worktreePath).toBe(worktreePath);
    expect(dry.bytes).toBe(await treeBytes(stateDir));
  });

  it("finishes a purge interrupted after the private repository was removed but before state.json was", async () => {
    const hub = await purgeHub();
    const item = await finishedAndArchived(hub, "survey-gone");
    const stateDir = path.join(hub.directory, "runs", item.runId);
    const repository = path.join(stateDir, "repository");
    const branch = `graphloom/${item.runId}`;
    await mkdir(stateDir, { recursive: true });
    await writeFile(path.join(stateDir, "state.json"), JSON.stringify({ runId: item.runId, status: "succeeded", intake: { repoPath: repository, pinnedHead: PRIVATE_REPOSITORY_COMMIT }, worktreePath: path.join(repository, "graphloom", item.runId), worktreeBranch: branch }));
    await writeFile(path.join(stateDir, "managed-run.json"), JSON.stringify({ protocolVersion: 1, hubId: "h-test", hubStateDir: hub.directory, submissionId: item.id, runId: item.runId, generation: 1, launchId: "l-test" }));
    expect(existsSync(repository)).toBe(false);
    await purge(hub.socket, item.id);
    expect(existsSync(stateDir)).toBe(false);
  });

  it("names purge in hub --help", async () => {
    const help = await invoke(["purge", "--help"]);
    expect(help.out).toContain("graphloom hub purge <submission>... | --archived");
    expect(help.out).toContain("--dry-run");
  });
});

describe("hub purge and the run-end teardown (core design §20)", () => {
  it("runs the teardown a run still owes before its files go; with no runner it refuses", async () => {
    const hub = await purgeHub();
    const item = await finishedAndArchived(hub, "teardown");
    const run = await runFor(hub, item);
    const state = JSON.parse(await readFile(path.join(run.stateDir, "state.json"), "utf8")) as Record<string, unknown>;
    const marker = path.join(await tempDir("gl-hub-teardown-"), "teardown.log");
    await writeFile(path.join(run.stateDir, "state.json"), JSON.stringify({
      ...state,
      status: "stopped",
      generation: 1,
      current: { stageId: "write", attempt: 1 },
      evidence: [],
      receipts: [],
      intake: { ...(state.intake as object), bundle: { bundlePath: hub.directory } },
      definition: { environment: { teardown: [{ id: "cluster", argv: ["sh", "-c", `printf '%s %s\\n' "$GRAPHLOOM_RUN_ID" "$GRAPHLOOM_TEARDOWN_TRIGGER" >> '${marker}'`] }] } },
    }));
    const target = { hubDirectory: hub.directory, submissionId: item.id, runId: item.runId, repoPath: hub.repo };
    await expect(purgeRunFiles(target)).rejects.toThrow(`cannot delete run ${item.runId}: it owes its run-end teardown and no runner was given to run it; pass force to delete it without one`);
    expect(existsSync(run.stateDir)).toBe(true);
    const jobs: Array<{ argv: string[]; env: Record<string, string> }> = [];
    const runner: Runner = {
      async runJob(job, ctx) {
        const input = job.input as { commands: Array<{ id: string; argv: string[] }>; env: Record<string, string> };
        jobs.push({ argv: input.commands[0]!.argv, env: input.env });
        await execFileAsync(input.commands[0]!.argv[0]!, input.commands[0]!.argv.slice(1), { env: { ...process.env, ...input.env } });
        return { status: "ok", summary: "ran", runId: ctx.runId, operationId: ctx.operationId, generation: ctx.generation, evidence: [{ kind: "command", payload: { command: { id: "cluster", exitCode: 0, stdoutTail: "", stderrTail: "" } } }] };
      },
    };
    await purgeRunFiles(target, { teardown: { runner } });
    expect(await readFile(marker, "utf8")).toBe(`${item.runId} deleted\n`);
    expect(jobs[0]!.env).toMatchObject({ GRAPHLOOM_RUN_ID: item.runId, GRAPHLOOM_TEARDOWN_TRIGGER: "deleted" });
    expect(existsSync(run.stateDir)).toBe(false);
    expect(existsSync(run.worktreePath)).toBe(false);
  });

  it("never runs a rehearsal's teardown on the host, also when the archive index no longer says that it was one: its run id does", async () => {
    const hub = await purgeHub();
    const item = await finishedAndArchived(hub, "rehearsed", { rehearsal: { scenario: "happy" } });
    expect(item.runId).toMatch(/^rehearsal-hub-/);
    const run = await runFor(hub, item);
    const file = path.join(run.stateDir, "state.json");
    const state = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
    await writeFile(file, JSON.stringify({ ...state, generation: 1, current: { stageId: "write", attempt: 1 }, evidence: [], receipts: [], definition: { environment: { teardown: [{ id: "cluster", argv: ["true"] }] } } }));
    let ran = 0;
    const runner: Runner = { async runJob() { ran += 1; throw new Error("the teardown ran"); } };
    // As the hub calls it for a run whose entry is gone: with its runner, not "skip".
    await purgeRunFiles({ hubDirectory: hub.directory, submissionId: item.id, runId: item.runId, repoPath: hub.repo }, { teardown: { runner } });
    expect(ran).toBe(0);
    expect(existsSync(run.stateDir)).toBe(false);
  });
});
