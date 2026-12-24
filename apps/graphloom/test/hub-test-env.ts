// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { HubContainmentUnavailable, type HubContainedResult, type HubContainedSpec, type HubDriver, type HubExecutionObservation } from "@graphloom/hub";
import type { HubInput, HubLaunch, HubSubmission, MonitorSnapshot } from "@graphloom/sdk";
import type { HubServiceConfig } from "../src/hub-config.js";
import { serveHub, type HubServiceOptions } from "../src/hub-server.js";
import type { HubDoctorResult } from "../src/hub-environment.js";

/** A doctor whose checks all pass: the default for test hubs, so a submit's preflight never runs the real doctor. */
export async function passingDoctor(): Promise<HubDoctorResult> {
  return { exitCode: 0, report: { ok: true, checks: [{ section: "host", name: "git", status: "pass", detail: "test" }], available: [], viable: { defaultHarness: [], enable: [], supervisors: [] } } };
}

/**
 * A stand-in for the real driver's `runContained`: the same protocol (the child is given its start line on stdin, a timeout, bounded
 * output) but NO cgroup, so no containment: tests of the logic around it, and of the real child's behaviour, use it.
 */
export function plainContained(spec: HubContainedSpec): Promise<HubContainedResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(spec.executable, spec.args, { cwd: spec.cwd, env: spec.env, stdio: ["pipe", "pipe", "pipe"] });
    let out = Buffer.alloc(0), err = Buffer.alloc(0), timedOut = false, tooLarge = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, spec.timeoutMs);
    child.stdout.on("data", (c: Buffer) => { if (tooLarge) return; out = Buffer.concat([out, c]); if (out.length > spec.maxStdoutBytes) { tooLarge = true; out = Buffer.alloc(0); child.kill("SIGKILL"); } });
    child.stderr.on("data", (c: Buffer) => { err = Buffer.concat([err, c]).subarray(-spec.maxStderrBytes); });
    child.stdin.on("error", () => undefined);
    child.once("error", (e) => { clearTimeout(timer); reject(e); });
    child.once("close", (code, signal) => { clearTimeout(timer); resolve({ exitCode: code, signal, stdout: out.toString("utf8"), stderrTail: err.toString("utf8"), timedOut, outputTooLarge: tooLarge, oomKilled: false }); });
    child.stdin.end(`${spec.startLine}\n`);
  });
}

export class SocketTestDriver implements HubDriver {
  /** What `runContained` runs; absent, the driver cannot contain a child (a hub then blocks a loop tick, failing closed). */
  contained: ((spec: HubContainedSpec) => Promise<HubContainedResult>) | undefined;
  containedSpecs: HubContainedSpec[] = [];
  async runContained(spec: HubContainedSpec): Promise<HubContainedResult> {
    this.containedSpecs.push(spec);
    if (this.contained === undefined) throw new HubContainmentUnavailable("this test driver has no contained runner");
    return this.contained(spec);
  }
  executions = new Map<string, HubExecutionObservation>();
  grants: string[] = [];
  peak = 0;
  async probe(): Promise<void> {}
  async prepare(launch: HubLaunch) {
    this.executions.set(launch.id, { execution: "live", ownerGone: false, externalStopped: false });
    this.peak = Math.max(this.peak, [...this.executions.values()].filter(item => item.execution === "live").length);
    return { bootId: "test-boot", pid: 123, startTime: "456" };
  }
  async grant(launch: HubLaunch): Promise<void> { this.grants.push(launch.id); }
  async inspect(launch: HubLaunch): Promise<HubExecutionObservation> {
    return this.executions.get(launch.id) ?? { execution: "drained", ownerGone: true, externalStopped: true };
  }
  async stop(launch: HubLaunch): Promise<void> { this.executions.set(launch.id, { execution: "drained", ownerGone: true, externalStopped: true }); }
  async kill(launch: HubLaunch): Promise<void> { await this.stop(launch); }
  complete(submission: HubSubmission): void {
    if (!submission.launch) throw new Error("No fake execution to complete");
    this.executions.set(submission.launch.id, { execution: "drained", ownerGone: true, externalStopped: true,
      observation: { protocolVersion: 1, observedAt: new Date().toISOString(), stateRevision: 1, progressRevision: 1, status: "succeeded", continuation: { kind: "complete" } } });
  }
}
export function fakeInput(file = "/tasks/task.yaml"): HubInput {
  const task = "graph: hello\nrepo: ./repo\nrequest: Test one graph.\n";
  return { task, taskDigest: createHash("sha256").update(task).digest("hex"), taskPath: file, repoPath: "/repo", baseCommit: "a".repeat(40), bundlePath: "/bundle", bundleDigest: "b".repeat(64), runtimePath: "/runtime/main.js", runtimeDigest: "c".repeat(64) };
}
export async function socketEnvironment(cleanups: Array<() => Promise<void>>, limit = 3, setup?: (directory: string) => Promise<void>, input: (file: string) => HubInput = fakeInput, environment?: NodeJS.ProcessEnv, observe?: (submission: HubSubmission) => Promise<MonitorSnapshot>, extra: Partial<HubServiceOptions> = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "gl-hub-http-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const config: HubServiceConfig = { directory, socket: path.join(directory, "hub.sock"), cgroupRoot: "/not-used", maxConcurrentRuns: limit,
    retry: { automatic: true, maxAutomaticResumes: 5, maxElapsedMs: 60000, baseDelayMs: 1000, maxDelayMs: 10000 }, pollIntervalMs: 1000, shutdownGraceMs: 0 };
  const driver = new SocketTestDriver();
  await setup?.(directory);
  // The hub's own environment: a temporary HOME, never the operator's configs.
  // A hub with its own environment runs the real doctor; others a passing stand-in.
  const service = await serveHub({ config, driver, systemdCheck: async () => ({ section: "host", name: "systemd user units", status: "pass", detail: "stand-in" }), ...(environment === undefined ? { doctor: passingDoctor } : {}), ...extra, environment: environment ?? { HOME: directory, PATH: process.env.PATH }, captureInput: async file => input(file), observe: observe ?? (async submission => ({
    schemaVersion: 1, frameId: `${submission.runId}:fixture`, observedAt: "2026-11-20T12:00:00Z",
    run: { id: submission.runId, status: "running", graph: "hello", currentStage: "Write", currentAttempt: 1 },
    sources: [{ id: "fixture-controller", status: "available", observedAt: "2026-11-20T12:00:00Z" }],
    usage: { metrics: [{ id: "tokens", label: "Output", value: null, unit: "tokens", source: "not reported" }] },
  } satisfies MonitorSnapshot)) });
  cleanups.push(() => service.close());
  return { service, driver, config, directory, socket: service.socket };
}
