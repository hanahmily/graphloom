// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { digestExecutorSource } from "@graphloom/runner";
import { readInstalledBundlePin, type IntakePin } from "@graphloom/controller";
import type { EvaluateOutcome } from "@graphloom/loop";
import type { HubInput, HubLaunch, HubSubmission, LoopCandidate } from "@graphloom/sdk";
import type { HubServiceConfig } from "../src/hub-config.js";
import { hubRequest } from "../src/hub-client.js";
import { inputDigest, materializeHubTask } from "../src/hub-input.js";
import { preparePluginLink, settlePluginLink } from "../src/hub-plugin.js";
import { serveHub } from "../src/hub-server.js";
import { fakeInput, passingDoctor, SocketTestDriver } from "./hub-test-env.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

/** The hub's real plugin-link seam on the fake driver: relink before a launch, reconcile after it drains. */
class PluginLinkDriver extends SocketTestDriver {
  override async prepare(launch: HubLaunch, submission?: HubSubmission) {
    await preparePluginLink(launch, submission!);
    return super.prepare(launch);
  }
  settleInput = settlePluginLink;
  /** The fake controller stops the run for an operator decision, with `manifest` as its plugin pin. */
  async stopWithPin(hub: string, submission: HubSubmission, manifest: string): Promise<void> {
    await writeRunPin(hub, submission, manifest);
    this.executions.set(submission.launch!.id, { execution: "drained", ownerGone: true, externalStopped: true,
      observation: { protocolVersion: 1, observedAt: new Date().toISOString(), stateRevision: 1, progressRevision: 1, status: "stopped", continuation: { kind: "operator", cause: "pin-drift", evidenceRefs: [] }, blocker: "needs the operator" } });
  }
}

/** The controller's pin of `bundle`, at the run's bundle path (the hub's private link), as intake records it. */
async function writeRunPin(hub: string, submission: HubSubmission, bundle: string): Promise<void> {
  const { runId } = submission;
  await mkdir(path.join(hub, "runs", runId), { recursive: true });
  const manifestRaw = await readFile(path.join(bundle, "graphloom.manifest.json"), "utf8");
  const pin = await readInstalledBundlePin({ graphId: "hello", version: "0", sdkProtocol: 1, bundlePath: bundle, manifestRaw, manifestDigest: "", entryDigest: "", digests: {} } as unknown as IntakePin["bundle"]);
  const privateLink = path.join(hub, "submissions", submission.id, "plugins", "hello");
  await writeFile(path.join(hub, "runs", runId, "state.json"), JSON.stringify({ runId, intake: { bundle: { ...pin, bundlePath: privateLink } } }));
}

/** Two installed GraphLoom versions, each with the `hello` plugin, and an operator task linking one. */
async function installation() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "gl-hub-plugin-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const plugin = async (version: string) => {
    const directory = path.join(root, "install", "versions", version, "examples", "plugins", "hello");
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "graphloom.manifest.json"), JSON.stringify({ graphId: "hello", version: "0.1.0", sdkProtocol: 1, entryPoints: { createGraph: "./index.js" } }));
    await writeFile(path.join(directory, "index.js"), `export const version = ${JSON.stringify(version)};\n`);
    return directory;
  };
  const v1 = await plugin("0.1.0");
  const v2 = await plugin("0.2.0");
  const tasks = path.join(root, "tasks", "hello");
  await mkdir(path.join(tasks, "plugins"), { recursive: true });
  await mkdir(path.join(root, "repo"));
  const task = path.join(tasks, "task.yaml");
  const text = "graph: hello\nrepo: ../../repo\nrequest: Say hello.\n";
  await writeFile(task, text);
  const operatorLink = path.join(tasks, "plugins", "hello");
  await symlink(v1, operatorLink, "dir");
  const input: HubInput = {
    task: text, taskDigest: createHash("sha256").update(text).digest("hex"), taskPath: task, repoPath: path.join(root, "repo"), baseCommit: "a".repeat(40),
    bundlePath: v1, bundleDigest: await digestExecutorSource(v1), pluginLink: operatorLink, runtimePath: "/runtime/main.js", runtimeDigest: "c".repeat(64),
  };
  const directory = path.join(root, "hub");
  await mkdir(directory, { mode: 0o700 });
  const config: HubServiceConfig = { directory, socket: path.join(directory, "hub.sock"), cgroupRoot: "/not-used", maxConcurrentRuns: 1,
    retry: { automatic: false, maxAutomaticResumes: 0, maxElapsedMs: 60000, baseDelayMs: 1000, maxDelayMs: 10000 }, pollIntervalMs: 1000, shutdownGraceMs: 0 };
  const driver = new PluginLinkDriver();
  const service = await serveHub({ config, driver, environment: { HOME: root, PATH: process.env.PATH }, captureInput: async () => input });
  cleanups.push(() => service.close());
  // Submit, start, and stop the run blocked on v1, as a real initial launch would leave it.
  const submitted = await hubRequest<HubSubmission>("POST", "/v1/submissions", { taskPath: task }, service.socket);
  await service.hub.tick();
  const started = service.hub.inspect(submitted.id);
  await materializeHubTask(started.input);
  await driver.stopWithPin(directory, started, v1);
  await service.hub.tick();
  expect(service.hub.inspect(submitted.id).state).toBe("blocked");
  const privateLink = path.join(directory, "submissions", submitted.id, "plugins", "hello");
  return { root, v1, v2, operatorLink, privateLink, directory, driver, service, id: submitted.id };
}

describe("hub resume --update-plugin", () => {
  it("moves a blocked run to the plugin the operator's link names now; a plain resume keeps the pinned one", async () => {
    const { v1, v2, operatorLink, privateLink, directory, driver, service, id } = await installation();
    expect(await realpath(privateLink)).toBe(v1);
    // The operator installs a newer GraphLoom and repoints the task's link at its plugin.
    await unlink(operatorLink);
    await symlink(v2, operatorLink, "dir");

    // A plain resume keeps the run's pinned plugin exactly.
    await hubRequest("POST", `/v1/submissions/${id}/resume`, { commandId: "plain" }, service.socket);
    await service.hub.tick();
    let current = service.hub.inspect(id);
    expect(current.launch?.command?.remedy).toBeUndefined();
    expect(await realpath(privateLink)).toBe(v1);
    await driver.stopWithPin(directory, current, v1);
    await service.hub.tick();
    current = service.hub.inspect(id);
    expect(current.state).toBe("blocked");
    expect(current.input.bundlePath).toBe(v1);
    expect(await realpath(privateLink)).toBe(v1);

    // --update-plugin re-resolves the operator's link; the controller accepts the new pin.
    const accepted = await hubRequest<HubSubmission>("POST", `/v1/submissions/${id}/resume`, { commandId: "update", remedy: { updatePlugin: true, upgrade: true } }, service.socket);
    expect(accepted.pendingCommand?.remedy?.plugin).toEqual({ bundlePath: v2, bundleDigest: await digestExecutorSource(v2) });
    expect(accepted.input.bundlePath).toBe(v1);
    await service.hub.tick();
    current = service.hub.inspect(id);
    expect(await realpath(privateLink)).toBe(v2);
    await driver.stopWithPin(directory, current, v2);
    await service.hub.tick();
    current = service.hub.inspect(id);
    expect(current.input.bundlePath).toBe(v2);
    expect(current.input.bundleDigest).toBe(await digestExecutorSource(v2));
    expect(await realpath(privateLink)).toBe(v2);

    // Later plain resumes stay on the new pin.
    await hubRequest("POST", `/v1/submissions/${id}/resume`, { commandId: "plain-again" }, service.socket);
    await service.hub.tick();
    expect(await realpath(privateLink)).toBe(v2);
  });

  it("points the run back at its pinned plugin when the controller refuses the update", async () => {
    const { v1, v2, operatorLink, privateLink, directory, driver, service, id } = await installation();
    await unlink(operatorLink);
    await symlink(v2, operatorLink, "dir");
    await hubRequest("POST", `/v1/submissions/${id}/resume`, { remedy: { updatePlugin: true } }, service.socket);
    await service.hub.tick();
    expect(await realpath(privateLink)).toBe(v2);
    // The controller refused (for example, a changed stage list): its pin stays v1.
    await driver.stopWithPin(directory, service.hub.inspect(id), v1);
    await service.hub.tick();
    const current = service.hub.inspect(id);
    expect(current.state).toBe("blocked");
    expect(current.input.bundlePath).toBe(v1);
    expect(await realpath(privateLink)).toBe(v1);
  });

  it("detects a refused update whose plugin shares the pinned manifest but not its entry", async () => {
    const { v1, v2, operatorLink, privateLink, directory, driver, service, id } = await installation();
    // Same manifest bytes in both versions; only the entry module differs.
    expect(await readFile(path.join(v2, "graphloom.manifest.json"), "utf8")).toBe(await readFile(path.join(v1, "graphloom.manifest.json"), "utf8"));
    await unlink(operatorLink);
    await symlink(v2, operatorLink, "dir");
    await hubRequest("POST", `/v1/submissions/${id}/resume`, { remedy: { updatePlugin: true } }, service.socket);
    await service.hub.tick();
    expect(await realpath(privateLink)).toBe(v2);
    await driver.stopWithPin(directory, service.hub.inspect(id), v1);
    await service.hub.tick();
    expect(service.hub.inspect(id).input.bundlePath).toBe(v1);
    expect(await realpath(privateLink)).toBe(v1);
  });

  it("answers a retried --update-plugin command from its record, even after the link moved or vanished", async () => {
    const { v2, operatorLink, service, id } = await installation();
    await unlink(operatorLink);
    await symlink(v2, operatorLink, "dir");
    const route = `/v1/submissions/${id}/resume`;
    const first = await hubRequest<HubSubmission>("POST", route, { commandId: "update-once", remedy: { updatePlugin: true } }, service.socket);
    await unlink(operatorLink);
    const again = await hubRequest<HubSubmission>("POST", route, { commandId: "update-once", remedy: { updatePlugin: true } }, service.socket);
    const command = (item: HubSubmission) => item.pendingCommand ?? item.launch?.command;
    expect(command(again)).toEqual(command(first));
    expect(command(again)?.remedy?.plugin?.bundlePath).toBe(v2);
    await expect(hubRequest("POST", route, { commandId: "update-once", remedy: { updatePlugin: true, upgrade: true } }, service.socket)).rejects.toMatchObject({ status: 409 });
  });

  it("refuses with a reason when the operator's plugin link is dangling or gone, and rejects a client-chosen bundle", async () => {
    const { root, v2, operatorLink, privateLink, v1, service, id } = await installation();
    await unlink(operatorLink);
    await symlink(path.join(root, "install", "versions", "9.9.9", "examples", "plugins", "hello"), operatorLink, "dir");
    await expect(hubRequest("POST", `/v1/submissions/${id}/resume`, { remedy: { updatePlugin: true } }, service.socket))
      .rejects.toMatchObject({ status: 400, message: expect.stringMatching(/plugin link .* points nowhere .*9\.9\.9.*point it at the installed plugin/) });
    await unlink(operatorLink);
    await expect(hubRequest("POST", `/v1/submissions/${id}/resume`, { remedy: { updatePlugin: true } }, service.socket))
      .rejects.toMatchObject({ status: 400, message: expect.stringContaining(`plugin link ${operatorLink} is gone`) });
    await expect(hubRequest("POST", `/v1/submissions/${id}/resume`, { remedy: { updatePlugin: true, plugin: { bundlePath: v2, bundleDigest: "d".repeat(64) } } }, service.socket))
      .rejects.toMatchObject({ status: 400, message: expect.stringContaining("set by the hub") });
    const current = service.hub.inspect(id);
    expect(current.state).toBe("blocked");
    expect(current.pendingCommand).toBeUndefined();
    expect(await readlink(privateLink)).toBe(v1);
  });

  it("refuses a link that names another graph's plugin", async () => {
    const { root, operatorLink, service, id } = await installation();
    const other = path.join(root, "other");
    await mkdir(other);
    await writeFile(path.join(other, "graphloom.manifest.json"), JSON.stringify({ graphId: "goodbye", version: "1.0.0" }));
    await unlink(operatorLink);
    await symlink(other, operatorLink, "dir");
    await expect(hubRequest("POST", `/v1/submissions/${id}/resume`, { remedy: { updatePlugin: true } }, service.socket))
      .rejects.toMatchObject({ status: 400, message: expect.stringContaining("names graph goodbye, not this run's hello") });
  });
});

/**
 * A loop's run after a new install: GraphLoom installs as `versions/<v>` with `current` naming the newest, the loop's own link
 * names `current/.../plugins/hello`, and a tick materializes each task's link at the version directory it resolved.
 */
async function loopInstallation() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "gl-hub-loop-plugin-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const plugin = async (version: string, reads: string[] = []) => {
    const directory = path.join(root, "install", "versions", version, "examples", "plugins", "hello");
    await mkdir(path.join(directory, "profiles"), { recursive: true });
    await writeFile(path.join(directory, "graphloom.manifest.json"), JSON.stringify({ graphId: "hello", version, sdkProtocol: 1, entryPoints: { createGraph: "./index.mjs" }, repository: "none", loop: { protocol: 1, reads } }));
    await writeFile(path.join(directory, "index.mjs"), `export const version = ${JSON.stringify(version)};\nexport function createGraph() { return {}; }\n`);
    return directory;
  };
  const v1 = await plugin("1.0.0");
  const v2 = await plugin("1.1.0");
  const current = path.join(root, "install", "current");
  await symlink(path.join("versions", "1.0.0"), current, "dir");
  /** A new GraphLoom install: `current` now names `version`. */
  const install = async (version: string) => { await unlink(current); await symlink(path.join("versions", version), current, "dir"); };
  const work = path.join(root, "loops", "nightly");
  await mkdir(path.join(work, "plugins"), { recursive: true });
  await mkdir(path.join(work, "profiles"));
  const loopLink = path.join(work, "plugins", "hello");
  await symlink(path.join(current, "examples", "plugins", "hello"), loopLink, "dir");
  await writeFile(path.join(work, "profiles", "p.json"), JSON.stringify({ name: "p" }));
  const file = path.join(work, "nightly.json");
  await writeFile(file, JSON.stringify({ name: "nightly", every: "1d", graph: "hello", profile: "p", sink: "hub", limits: { maxStartsPerTick: 5, maxLiveRuns: 5, maxStartsPerDay: 50 }, task: { request: "Handle {key}." } }));

  const directory = path.join(root, "hub");
  await mkdir(directory, { mode: 0o700 });
  const config: HubServiceConfig = { directory, socket: path.join(directory, "hub.sock"), cgroupRoot: "/not-used", maxConcurrentRuns: 1,
    retry: { automatic: false, maxAutomaticResumes: 0, maxElapsedMs: 60000, baseDelayMs: 1000, maxDelayMs: 10000 }, pollIntervalMs: 1000, shutdownGraceMs: 0 };
  const driver = new PluginLinkDriver();
  // Intake as captureHubInput does it: the task's link resolved for the pin, and the link itself as the plugin source.
  const capture = async (taskFile: string): Promise<HubInput> => {
    const task = await readFile(taskFile, "utf8");
    const link = path.join(path.dirname(taskFile), "plugins", "hello");
    const bundlePath = await realpath(link);
    return { ...fakeInput(taskFile), task, taskDigest: createHash("sha256").update(task).digest("hex"), repoPath: path.dirname(taskFile), bundlePath, bundleDigest: await digestExecutorSource(bundlePath), pluginLink: link };
  };
  const outcome: EvaluateOutcome = { kind: "candidates", candidates: [{ key: "a", taskArgs: [] } satisfies LoopCandidate], transcript: { protocol: 1, now: "", rounds: [] } };
  const service = await serveHub({ config, driver, doctor: passingDoctor, environment: { HOME: root, PATH: process.env.PATH }, captureInput: capture,
    loopEvaluate: async () => outcome, loopTimer: { every: () => () => undefined } });
  cleanups.push(() => service.close());
  await hubRequest("POST", "/v1/loops", { definitionPath: file }, service.socket);
  await hubRequest("POST", "/v1/loops/nightly/enable", {}, service.socket);
  const { tickId } = await hubRequest<{ tickId: string }>("POST", "/v1/loops/nightly/tick", {}, service.socket);
  for (let i = 0; ; i++) {
    const reply = await hubRequest<{ status: string; result?: unknown }>("GET", `/v1/loops/nightly/ticks/${tickId}`, undefined, service.socket);
    if (reply.status !== "running") { expect(reply).toMatchObject({ status: "done", result: { kind: "decided" } }); break; }
    if (i > 500) throw new Error("tick did not finish");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const id = service.hub.list().submissions.find((item) => item.key === "loop:nightly:a:0")!.id;
  /** Starts the submission's launch and stops the run blocked, pinned to `bundle`, as a real launch would leave it. */
  const block = async (submission: string, bundle: string) => {
    await service.hub.tick();
    const started = service.hub.inspect(submission);
    await materializeHubTask(started.input);
    await driver.stopWithPin(directory, started, bundle);
    await service.hub.tick();
    expect(service.hub.inspect(submission).state).toBe("blocked");
  };
  await block(id, v1);
  const privateLink = (submission: string) => path.join(directory, "submissions", submission, "plugins", "hello");
  return { root, v1, v2, plugin, install, loopLink, directory, driver, service, id, block, privateLink, capture };
}

describe("hub resume --update-plugin on a loop's run", () => {
  it("follows the loop's own link to the plugin a new install put there; without --update-plugin the run stays pinned", async () => {
    const { v1, v2, install, loopLink, directory, driver, service, id, privateLink } = await loopInstallation();
    const submission = service.hub.inspect(id);
    // The run is pinned to the version the tick resolved; its plugin source is the loop's link, not the task directory's.
    expect(submission.input.bundlePath).toBe(v1);
    expect(submission.input.pluginLink).toBe(loopLink);
    expect(await readlink(path.join(path.dirname(submission.input.taskPath), "plugins", "hello"))).toBe(v1);

    await install("1.1.0");
    // A new install moves nothing by itself: a plain resume keeps the run on its pinned plugin.
    await hubRequest("POST", `/v1/submissions/${id}/resume`, { commandId: "plain" }, service.socket);
    await service.hub.tick();
    expect(await realpath(privateLink(id))).toBe(v1);
    await driver.stopWithPin(directory, service.hub.inspect(id), v1);
    await service.hub.tick();
    expect(service.hub.inspect(id)).toMatchObject({ state: "blocked", input: { bundlePath: v1 } });

    // --update-plugin follows the loop's link to the new install's plugin; the controller accepts it.
    const accepted = await hubRequest<HubSubmission & { notice?: string }>("POST", `/v1/submissions/${id}/resume`, { commandId: "update", remedy: { updatePlugin: true, upgrade: true } }, service.socket);
    expect(accepted.pendingCommand?.remedy?.plugin).toEqual({ bundlePath: v2, bundleDigest: await digestExecutorSource(v2) });
    expect(accepted.notice).toBeUndefined();
    await service.hub.tick();
    expect(await realpath(privateLink(id))).toBe(v2);
    await driver.stopWithPin(directory, service.hub.inspect(id), v2);
    await service.hub.tick();
    expect(service.hub.inspect(id).input).toMatchObject({ bundlePath: v2, bundleDigest: await digestExecutorSource(v2), pluginLink: loopLink });
  });

  it("keeps the run on its plugin when the controller refuses the new one (a changed topology or contract)", async () => {
    const { v1, plugin, install, directory, driver, service, id, privateLink } = await loopInstallation();
    await plugin("2.0.0", ["acme/list"]);
    await install("2.0.0");
    await hubRequest("POST", `/v1/submissions/${id}/resume`, { remedy: { updatePlugin: true } }, service.socket);
    await service.hub.tick();
    // The controller's plugin-update rules refuse it: its pin stays the old bundle, and so does the hub's record and link.
    await driver.stopWithPin(directory, service.hub.inspect(id), v1);
    await service.hub.tick();
    const current = service.hub.inspect(id);
    expect(current).toMatchObject({ state: "blocked", input: { bundlePath: v1 } });
    expect(current.lastResume).toMatchObject({ status: "refused" });
    expect(await realpath(privateLink(id))).toBe(v1);
  });

  it("says so when the loop's link names nothing newer, and the resume goes on unchanged", async () => {
    const { v1, loopLink, service, id } = await loopInstallation();
    const accepted = await hubRequest<HubSubmission & { notice?: string }>("POST", `/v1/submissions/${id}/resume`, { commandId: "same", remedy: { updatePlugin: true } }, service.socket);
    // A retried command ID is answered from the record, notice included.
    const again = await hubRequest<HubSubmission & { notice?: string }>("POST", `/v1/submissions/${id}/resume`, { commandId: "same", remedy: { updatePlugin: true } }, service.socket);
    expect(again.notice).toBe(accepted.notice);
    expect(accepted.notice).toBe(`--update-plugin: no newer plugin: the run's plugin source ${loopLink} still names ${v1} (hello 1.0.0), the bundle the run is pinned to; the resume goes on with it unchanged. To move the run, point that link at the newer plugin, then resume --update-plugin again`);
    expect(accepted.pendingCommand?.remedy?.plugin?.bundlePath).toBe(v1);
  });

  it("moves a submission recorded before the loop's link was (its link is the task directory's) by the loop's link as it is now", async () => {
    const { v1, v2, install, directory, driver, service, id, block, privateLink, capture } = await loopInstallation();
    // As an older hub recorded a loop's start: the task directory's link, which names the version the tick resolved.
    const taskFile = service.hub.inspect(id).input.taskPath;
    const legacy = await capture(taskFile);
    expect(legacy.pluginLink).toBe(path.join(directory, "loops", "nightly", "tasks", path.basename(path.dirname(taskFile)), "plugins", "hello"));
    const { id: old } = await service.hub.submit({ input: legacy, requestDigest: inputDigest(legacy), key: "loop:nightly:b:0" });
    await hubRequest("POST", `/v1/submissions/${id}/cancel`, {}, service.socket);
    await service.hub.tick();
    await block(old, v1);
    await install("1.1.0");
    const accepted = await hubRequest<HubSubmission & { notice?: string }>("POST", `/v1/submissions/${old}/resume`, { remedy: { updatePlugin: true, upgrade: true } }, service.socket);
    expect(accepted.pendingCommand?.remedy?.plugin?.bundlePath).toBe(v2);
    expect(accepted.notice).toBeUndefined();
    await service.hub.tick();
    expect(await realpath(privateLink(old))).toBe(v2);
    await driver.stopWithPin(directory, service.hub.inspect(old), v2);
    await service.hub.tick();
    expect(service.hub.inspect(old).input.bundlePath).toBe(v2);
  });
});
