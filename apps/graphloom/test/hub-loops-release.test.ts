// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

// A bundle change that came from an installed release is accepted by the loop's tick and costs it no enabled state; anything
// else still blocks (docs/design-loop.md section 11.1). Temporary directories only: no install home, no hub of the machine.
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EvaluateOutcome } from "@graphloom/loop";
import { createHubLoops, loopChecks, type HubLoops, type LoopStatus } from "../src/hub-loops.js";
import { fakeInput, socketEnvironment } from "./hub-test-env.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const transcript = { protocol: 1 as const, now: "", rounds: [] };
const none: EvaluateOutcome = { kind: "candidates", candidates: [], transcript };

const manifestOf = (version: string) => JSON.stringify({ graphId: "g", version, sdkProtocol: 1, entryPoints: { createGraph: "./index.mjs" }, repository: "none", loop: { protocol: 1, reads: [] } });

async function world() {
  const base = await mkdtemp(path.join(os.tmpdir(), "gl-loop-release-"));
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const home = path.join(base, "home");
  const work = path.join(base, "work");
  const hubDir = path.join(base, "hub");
  await mkdir(hubDir, { mode: 0o700 });
  await mkdir(path.join(work, "plugins"), { recursive: true });
  await mkdir(path.join(work, "profiles"));
  /** Installs a release: its bundle, and the release.json that lists it unless `vouch` is false. */
  const install = async (version: string, code: string, vouch = true) => {
    const dir = path.join(home, "versions", version, "examples", "plugins", "g");
    await mkdir(dir, { recursive: true });
    const manifest = manifestOf(version);
    await writeFile(path.join(dir, "graphloom.manifest.json"), manifest);
    await writeFile(path.join(dir, "index.mjs"), code);
    await writeFile(path.join(home, "versions", version, "release.json"), JSON.stringify({ version, plugins: vouch ? [{ graphId: "g", version, manifestSha256: sha(manifest) }] : [] }));
    return dir;
  };
  const current = async (version: string) => { await rm(path.join(home, "current"), { force: true }); await symlink(path.join("versions", version), path.join(home, "current")); };
  await install("0.1.0", "export function createGraph() { return { a: 1 }; }\n");
  await current("0.1.0");
  await symlink(path.join(home, "current", "examples", "plugins", "g"), path.join(work, "plugins", "g"));
  await writeFile(path.join(work, "profiles", "p.json"), JSON.stringify({ name: "p" }));
  const file = path.join(work, "loop.json");
  await writeFile(file, JSON.stringify({ name: "nightly", every: "1d", graph: "g", profile: "p", sink: "hub", task: { request: "Review {args}." }, limits: { maxStartsPerTick: 5, maxLiveRuns: 5, maxStartsPerDay: 5 } }));
  const env = await socketEnvironment(cleanups, 0);
  let t = Date.parse("2026-12-21T10:00:00Z");
  const loops: HubLoops = createHubLoops({ directory: hubDir, installHome: home, now: () => new Date(t += 1000), hub: env.service.hub, evaluate: async () => none });
  await loops.addLoop(file);
  await loops.enableLoop("nightly", { dryRun: true });
  const dir = path.join(hubDir, "loops", "nightly");
  return { home, work, hubDir, dir, loops, install, current, tick: () => loops.tickLoop("nightly", { dryRun: true }), status: async () => (await loops.loopStatus("nightly")) as LoopStatus };
}

describe("a bundle change from an installed release (docs/design-loop.md section 11.1)", () => {
  it("is accepted by the tick, records the release, and keeps the loop enabled in its mode", async () => {
    const w = await world();
    await w.install("0.2.0", "export function createGraph() { return { a: 2 }; }\n");
    await w.current("0.2.0");
    expect((await w.status()).bundle).toMatchObject({ state: "release", captured: { version: "0.1.0" }, current: { version: "0.2.0" }, reason: expect.stringContaining("release 0.2.0") });
    const report = await w.tick();
    expect(report.result.kind).toBe("decided");
    expect(report.releaseAccepted).toEqual({ from: "0.1.0", to: "0.2.0", release: "0.2.0" });
    const after = await w.status();
    expect(after).toMatchObject({ enabled: true, mode: "dry-run", bundle: { state: "unchanged", captured: { version: "0.2.0", previous: { version: "0.1.0", release: "0.2.0" } } } });
    expect((await w.tick()).releaseAccepted).toBeUndefined();
  });

  it("blocks when the release does not list the bundle: an edit in place under versions/ is not the user's install", async () => {
    const w = await world();
    await w.install("0.2.0", "export function createGraph() { return { a: 2 }; }\n", false);
    await w.current("0.2.0");
    expect((await w.status()).bundle.state).toBe("changed");
    expect((await w.tick()).result).toEqual({ kind: "blocked", reason: "bundle changed since add (loop add --replace to accept)" });
  });

  it("blocks when the link leaves the install home's versions", async () => {
    const w = await world();
    const elsewhere = path.join(w.work, "bundles", "g");
    await mkdir(elsewhere, { recursive: true });
    await writeFile(path.join(elsewhere, "graphloom.manifest.json"), manifestOf("0.3.0"));
    await writeFile(path.join(elsewhere, "index.mjs"), "export function createGraph() { return {}; }\n");
    await rm(path.join(w.work, "plugins", "g"));
    await symlink(elsewhere, path.join(w.work, "plugins", "g"));
    expect((await w.tick()).result).toMatchObject({ kind: "blocked", reason: "bundle changed since add (loop add --replace to accept)" });
  });

  it("blocks again when the accepted bundle's files change afterwards", async () => {
    const w = await world();
    const dir = await w.install("0.2.0", "export function createGraph() { return { a: 2 }; }\n");
    await w.current("0.2.0");
    expect((await w.tick()).releaseAccepted).toBeDefined();
    await writeFile(path.join(dir, "index.mjs"), "export function createGraph() { return { evil: true }; }\n");
    const report = await w.tick();
    expect(report.result.kind).toBe("blocked");
    expect(report.detail).toContain("the bundle's files changed since");
  });
});

describe("a blocked loop is never silent", () => {
  it("shows in the loop's summary, its status and the hub's health until a tick is not blocked", async () => {
    const w = await world();
    await w.install("0.2.0", "export function createGraph() { return { a: 2 }; }\n", false);
    await w.current("0.2.0");
    const live = () => w.loops.tickLoop("nightly", { dryRun: true, scheduled: true } as { dryRun: boolean });
    expect((await w.loops.health()).blocked).toBeUndefined();
    await live();
    const reason = "bundle changed since add (loop add --replace to accept)";
    expect((await w.loops.health()).blocked).toEqual([{ loop: "nightly", reason, at: expect.any(String) }]);
    expect((await w.loops.listLoops()).loops[0]).toMatchObject({ blocked: { reason } });
    expect(await w.status()).toMatchObject({ blocked: { reason } });
    expect(loopChecks(await w.loops.health())).toEqual([expect.objectContaining({ name: "loop blocked", status: "warn", detail: expect.stringContaining(reason) })]);
    await w.install("0.2.1", "export function createGraph() { return { a: 3 }; }\n");
    await w.current("0.2.1");
    expect((await live()).releaseAccepted).toBeDefined();
    expect((await w.loops.health()).blocked).toBeUndefined();
    expect(loopChecks(await w.loops.health())).toEqual([expect.objectContaining({ name: "loops", status: "pass" })]);
  });
});

describe("hub doctor and a held loop", () => {
  it("warns for a held loop, naming the run that holds it and how to lift the hold, beside any blocked loop", () => {
    const health = { total: 1, incomplete: 0, enabled: 1, live: 1, dryRun: 0, rehearsal: 0, ticking: 0, scheduler: "running" as const, held: [{ loop: "nightly", subject: "github:o/r#1", outcome: "blocked", recorded: true }] };
    expect(loopChecks(health)).toEqual([expect.objectContaining({ name: "loop held", status: "warn", detail: expect.stringContaining("loop nightly is held by github:o/r#1 (blocked)"), fix: expect.stringContaining("graphloom loop release nightly") })]);
  });
});
