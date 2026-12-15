// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { createHash } from "node:crypto";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { LoopStore, type EvaluateOutcome } from "@graphloom/loop";
import type { LoopCandidate } from "@graphloom/sdk";
import { hubRequest, type HubHttpError } from "../src/hub-client.js";
import { createHubLoops, EVALUATOR_UNWIRED, type LoopEvaluationRequest, type HubLoops, type LoopStatus, type LoopUnparkReply, type TickReport, type TickStatusReply } from "../src/hub-loops.js";
import { loopCommand } from "../src/loop-cli.js";
import { fakeInput, socketEnvironment } from "./hub-test-env.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const transcript = { protocol: 1 as const, now: "", rounds: [] };
const cands = (...keys: string[]): EvaluateOutcome => ({ kind: "candidates", candidates: keys.map((key): LoopCandidate => ({ key, taskArgs: [key] })), transcript });
const refusal = async (promise: Promise<unknown>) => promise.then(() => undefined, (error: unknown) => error as HubHttpError);

/** A stand-in evaluator: `next` is what the following tick finds; a `gate` holds it until released. */
function stub(first: EvaluateOutcome = cands("a")) {
  const state = { next: first, calls: 0, gate: undefined as undefined | Promise<void>, requests: [] as LoopEvaluationRequest[], during: undefined as undefined | (() => Promise<void>) };
  const evaluate = async (request?: LoopEvaluationRequest): Promise<EvaluateOutcome> => { state.calls++; if (request) state.requests.push(request); if (state.gate) await state.gate; await state.during?.(); return state.next; };
  return { state, evaluate };
}
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

let counter = 0;
/** A hub dir with a loop `nightly` over a synthetic bundle `g` (manifest rewritable), and a real hub (limit 0: submissions stay queued). */
async function world(over: Record<string, unknown> = {}, evaluator = stub()) {
  const base = await mkdtemp(path.join(os.tmpdir(), "gl-loop-tick-"));
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const hubDir = path.join(base, "hub");
  const work = path.join(base, "work");
  await mkdir(hubDir, { mode: 0o700 });
  await mkdir(path.join(work, "plugins"), { recursive: true });
  await mkdir(path.join(work, "bundles", "v1"), { recursive: true });
  await symlink(path.join(work, "bundles", "v1"), path.join(work, "plugins", "g"));
  await mkdir(path.join(work, "profiles"));
  const manifest = path.join(work, "plugins", "g", "graphloom.manifest.json");
  const writeManifest = (version: string, extra: Record<string, unknown> = {}) => writeFile(manifest, JSON.stringify({ graphId: "g", version, sdkProtocol: 1, entryPoints: { createGraph: "./index.mjs" }, repository: "none", loop: { protocol: 1, reads: [] }, ...extra }));
  await writeManifest("1.0.0");
  await writeFile(path.join(work, "plugins", "g", "index.mjs"), "export function createGraph() { return {}; }\n");
  await writeFile(path.join(work, "profiles", "p.json"), JSON.stringify({ name: "p" }));
  const file = path.join(work, "loop.json");
  await writeFile(file, JSON.stringify({ name: "nightly", every: "1d", graph: "g", profile: "p", sink: "hub", limits: { maxStartsPerTick: 5, maxLiveRuns: 5, maxStartsPerDay: 5 }, ...over }));
  const env = await socketEnvironment(cleanups, 0);
  let t = Date.parse("2026-11-30T10:00:00Z");
  const loops: HubLoops = createHubLoops({ directory: hubDir, now: () => new Date(t += 1000), hub: env.service.hub, evaluate: evaluator.evaluate });
  await loops.addLoop(file);
  const dir = path.join(hubDir, "loops", "nightly");
  const submit = async (key: string) => {
    const result = await env.service.hub.submit({ key, requestDigest: sha(`task ${counter++}`), input: fakeInput() });
    return result as { id: string; runId: string };
  };
  /** Another loop over the same bundle and profile, in the same hub dir. */
  const addOther = async (name: string, limits: object = { maxStartsPerTick: 5, maxLiveRuns: 5, maxStartsPerDay: 5 }) => {
    const f = path.join(work, `${name}.json`);
    await writeFile(f, JSON.stringify({ name, every: "1d", graph: "g", profile: "p", sink: "hub", limits }));
    await loops.addLoop(f);
  };
  const link = path.join(work, "plugins", "g");
  /** A copy of the bundle at bundles/<name> with the given version. */
  const copyBundle = async (name: string, version: string) => {
    await cp(path.join(work, "bundles", "v1"), path.join(work, "bundles", name), { recursive: true });
    await writeFile(path.join(work, "bundles", name, "graphloom.manifest.json"), JSON.stringify({ graphId: "g", version, sdkProtocol: 1, entryPoints: { createGraph: "./index.mjs" }, repository: "none", loop: { protocol: 1, reads: [] } }));
  };
  const repoint = async (target: string) => { await rm(link); await symlink(path.join(work, "bundles", target), link); };
  return { base, work, link, addOther, copyBundle, repoint, hubDir, dir, loops, env, evaluator, manifest, writeManifest, submit, tick: () => loops.tickLoop("nightly", { dryRun: true }) };
}

describe("a dry-run tick on a real hub", () => {
  it("decides, writes the log and the tick file, and creates no intent, lock, state or submission", async () => {
    const w = await world({}, stub(cands("a", "b")));
    const report = await w.tick();
    expect(report).toMatchObject({ dryRun: true, result: { kind: "decided" }, droppedDecisions: 0, version: "1.0.0", bundleDigest: sha(await readFile(w.manifest)) });
    expect(report.tickId).toMatch(/^t-20261130T1000\d\dZ-[0-9a-f]{8}$/);
    expect(report.decisions).toEqual([
      { subject: "a", action: "start", key: "loop:nightly:a:0", generation: 0 },
      { subject: "b", action: "start", key: "loop:nightly:b:0", generation: 0 },
    ]);
    expect((await readdir(w.dir)).sort()).toEqual(["decisions.ndjson", "definition.json", "ledger.json", "loop.json", "profile.json", "ticks"]);
    expect(w.env.service.hub.list().submissions).toEqual([]);
    const lines = (await readFile(path.join(w.dir, "decisions.ndjson"), "utf8")).trimEnd().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ tickId: report.tickId, dryRun: true, result: { kind: "decided" }, candidates: 2, started: 2, skipped: 0, bundleDigest: report.bundleDigest, version: "1.0.0" });
    expect((await stat(path.join(w.dir, "decisions.ndjson"))).mode & 0o777).toBe(0o600);
    const file = path.join(w.dir, "ticks", `${report.tickId}.json`);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ tickId: report.tickId, transcript: { protocol: 1 }, decisions: [{ subject: "a" }, { subject: "b" }] });
  });

  it("leaves an existing state.json byte for byte as it was, and takes no lock", async () => {
    const w = await world({}, stub(cands("a")));
    const store = await LoopStore.open(w.dir);
    await store.intent("a", "loop:nightly:a:0", "2026-11-30T09:00:00Z");
    await store.started("loop:nightly:a:0", "run-1");
    await store.unpark("a");
    await store.close();
    const before = await readFile(path.join(w.dir, "state.json"));
    const writer = await LoopStore.open(w.dir); // a writer is holding the loop: a tick still reads
    try {
      const report = await w.tick();
      // The subject is at generation 1 in the store: the key is looked up and decided at that generation.
      expect(report.decisions).toEqual([{ subject: "a", action: "start", key: "loop:nightly:a:1", generation: 1 }]);
    } finally { await writer.close(); }
    expect(await readFile(path.join(w.dir, "state.json"))).toEqual(before);
  });

  it("finds real submissions by key: live, then canceled, then archived, and counts live runs", async () => {
    const w = await world({}, stub(cands("a", "b")));
    const a = await w.submit("loop:nightly:a:0");
    await w.submit("some-other-key");
    await w.submit("loop:nightly-two:z:0");
    let report = await w.tick();
    expect(report.decisions).toEqual([
      { subject: "a", action: "skip", key: "loop:nightly:a:0", generation: 0, reason: "live: already queued" },
      { subject: "b", action: "start", key: "loop:nightly:b:0", generation: 0 },
    ]);
    expect(((await w.loops.loopStatus("nightly")) as LoopStatus).liveRuns).toBe(1);
    await w.env.service.hub.cancel(a.id, { commandId: "c1" });
    report = await w.tick();
    expect(report.decisions[0]).toMatchObject({ action: "skip", reason: "already canceled; not restarted" });
    expect(((await w.loops.loopStatus("nightly")) as LoopStatus).liveRuns).toBe(0);
    await w.env.service.hub.archive(a.id);
    report = await w.tick();
    expect(report.decisions[0]).toMatchObject({ action: "skip", reason: "archived; not restarted" });
    // The hub still holds exactly the three submissions' worth of keys: the ticks submitted nothing.
    expect(w.env.service.hub.list().submissions).toHaveLength(2);
  });

  it("applies maxLiveRuns against the hub's live count", async () => {
    const w = await world({ limits: { maxStartsPerTick: 5, maxLiveRuns: 1, maxStartsPerDay: 5 } }, stub(cands("b")));
    await w.submit("loop:nightly:a:0");
    expect((await w.tick()).decisions).toEqual([{ subject: "b", action: "skip", key: "loop:nightly:b:0", generation: 0, reason: "maxLiveRuns reached" }]);
  });

  it("records each subject the plugin skipped, with its reason, in the decisions, the log and loop status", async () => {
    const w = await world({}, stub({ ...cands("a"), skipped: [{ key: "b", reason: "blocked by #20 (open)" }, { key: "c", reason: "milestone M2 waits for M1 (open: #5)" }] } as EvaluateOutcome));
    const report = await w.tick();
    expect(report.decisions).toEqual([
      { subject: "a", action: "start", key: "loop:nightly:a:0", generation: 0 },
      { subject: "b", action: "skip", key: "loop:nightly:b:0", generation: 0, reason: "blocked by #20 (open)" },
      { subject: "c", action: "skip", key: "loop:nightly:c:0", generation: 0, reason: "milestone M2 waits for M1 (open: #5)" },
    ]);
    expect(JSON.parse((await readFile(path.join(w.dir, "decisions.ndjson"), "utf8")).trim())).toMatchObject({ candidates: 1, started: 1, skipped: 2 });
    const status = (await w.loops.loopStatus("nightly")) as LoopStatus;
    expect(JSON.stringify(status)).toContain("blocked by #20 (open)");
  });

  it("skips a candidate whose run key is too long, and a duplicate subject", async () => {
    const long = "x".repeat(250);
    const w = await world({}, stub(cands(long, "a", "a")));
    const report = await w.tick();
    expect(report.decisions.map((d) => [d.action, d.reason])).toEqual([["skip", "run key too long"], ["start", undefined], ["skip", "duplicate subject in this tick"]]);
  });

  it.each([
    [{ kind: "refused", reason: "profile refused", transcript } as EvaluateOutcome, { kind: "refused", reason: "profile refused" }],
    [{ kind: "blocked", reason: "hook failed", transcript } as EvaluateOutcome, { kind: "blocked", reason: "hook failed" }],
    [{ kind: "deferred", until: "2026-11-30T12:00:00Z", reason: "rate limit", transcript } as EvaluateOutcome, { kind: "deferred", until: "2026-11-30T12:00:00Z", reason: "rate limit" }],
  ])("reports the evaluator's %j as the tick's result", async (outcome, expected) => {
    const w = await world({}, stub(outcome));
    const report = await w.tick();
    expect(report.result).toEqual(expected);
    expect(report.decisions).toEqual([]);
    expect(JSON.parse((await readFile(path.join(w.dir, "decisions.ndjson"), "utf8")).trim())).toMatchObject({ result: expected, candidates: 0 });
  });

  it("turns a throwing evaluator into a blocked tick, still logged", async () => {
    const w = await world({}, { ...stub(), evaluate: async () => { throw new Error("child died"); } });
    expect((await w.tick()).result).toEqual({ kind: "blocked", reason: "evaluator failed: child died" });
    expect((await readFile(path.join(w.dir, "decisions.ndjson"), "utf8")).trim().split("\n")).toHaveLength(1);
  });
});

describe("the bundle at tick time", () => {
  it("is blocked, with the evaluator never asked, when the manifest changed since add", async () => {
    const w = await world();
    await w.writeManifest("2.0.0", { loop: { protocol: 1, reads: ["acme/list"] } });
    const report = await w.tick();
    expect(report.result).toEqual({ kind: "blocked", reason: "bundle changed since add (loop add --replace to accept)" });
    expect(report).toMatchObject({ version: "2.0.0", bundleDigest: sha(await readFile(w.manifest)) });
    expect(w.evaluator.state.calls).toBe(0);
    expect(JSON.parse((await readFile(path.join(w.dir, "decisions.ndjson"), "utf8")).trim())).toMatchObject({ result: { kind: "blocked" }, version: "2.0.0" });
  });

  it("is blocked as missing when the link no longer resolves", async () => {
    const w = await world();
    await rm(w.manifest);
    const report = await w.tick();
    expect(report.result).toEqual({ kind: "blocked", reason: "bundle missing" });
    expect(report.bundleDigest).toBeUndefined();
    expect(report.detail).toMatch(/manifest|graph bundle|not found/);
    expect(w.evaluator.state.calls).toBe(0);
  });

  it("runs again after loop add --replace accepts the new manifest", async () => {
    const w = await world();
    await w.writeManifest("2.0.0", { taskConfig: "required" });
    expect((await w.tick()).result.kind).toBe("blocked");
    await w.loops.addLoop(path.join(path.dirname(path.dirname(w.manifest)), "..", "loop.json"), { replace: true });
    expect((await w.tick()).result).toEqual({ kind: "decided" });
  });
});

describe("a version-only bundle change (docs/design-loop.md section 11)", () => {
  const definitionOf = async (w: Awaited<ReturnType<typeof world>>) => JSON.parse(await readFile(path.join(w.dir, "definition.json"), "utf8")) as { bundle: Record<string, unknown> };

  it("is accepted by the tick: it decides on the installed version, records the move, and raises no block", async () => {
    const w = await world({}, stub(cands("a")));
    const before = await definitionOf(w);
    expect(before.bundle.versionlessDigest).toMatch(/^v1:[0-9a-f]{64}$/);
    // The version stamp in the code moves with the manifest's version, as a release's bump writes it.
    await writeFile(path.join(w.work, "bundles", "v1", "index.mjs"), "export const GRAPH_VERSION = \"1.0.0\";\nexport function createGraph() { return {}; }\n");
    await w.loops.addLoop(path.join(w.work, "loop.json"), { replace: true });
    const captured = await definitionOf(w);
    expect((await w.loops.loopStatus("nightly") as LoopStatus).bundle.state).toBe("unchanged");
    await writeFile(path.join(w.work, "bundles", "v1", "index.mjs"), "export const GRAPH_VERSION = \"1.0.1\";\nexport function createGraph() { return {}; }\n");
    await w.writeManifest("1.0.1");
    const pending = await w.loops.loopStatus("nightly") as LoopStatus;
    expect(pending.bundle).toMatchObject({ state: "version-only", captured: { version: "1.0.0" }, current: { version: "1.0.1" } });
    const report = await w.tick();
    expect(report.result).toEqual({ kind: "decided" });
    expect(report).toMatchObject({ version: "1.0.1", bundleDigest: sha(await readFile(w.manifest)), versionOnly: { from: "1.0.0", to: "1.0.1" } });
    expect(w.evaluator.state.calls).toBe(1);
    expect(w.evaluator.state.requests[0]!.bundle).toMatchObject({ version: "1.0.1", manifestDigest: sha(await readFile(w.manifest)) });
    expect(JSON.parse((await readFile(path.join(w.dir, "decisions.ndjson"), "utf8")).trim().split("\n").at(-1)!)).toMatchObject({ result: { kind: "decided" }, version: "1.0.1", versionOnly: { from: "1.0.0", to: "1.0.1" } });
    // The new version is captured, with the move it accepted.
    const after = await definitionOf(w);
    expect(after.bundle).toEqual({
      manifestDigest: sha(await readFile(w.manifest)), version: "1.0.1", versionlessDigest: captured.bundle.versionlessDigest,
      previous: { version: "1.0.0", manifestDigest: captured.bundle.manifestDigest, acceptedAt: report.now },
    });
    const status = await w.loops.loopStatus("nightly") as LoopStatus;
    expect(status.bundle).toMatchObject({ state: "unchanged", captured: { version: "1.0.1", previous: { version: "1.0.0" } } });
    // The next tick has nothing to accept.
    const next = await w.tick();
    expect(next.result).toEqual({ kind: "decided" });
    expect(next.versionOnly).toBeUndefined();
  });

  it("checks an accepted capture's files again every tick: a bundle edited in place after its new manifest blocks", async () => {
    const w = await world({}, stub(cands("a")));
    // An in-place upgrade writes the new manifest first: a tick in between sees a version-only change and accepts it.
    await w.writeManifest("1.0.1");
    expect((await w.tick())).toMatchObject({ result: { kind: "decided" }, versionOnly: { from: "1.0.0", to: "1.0.1" } });
    // Then the code lands, under the manifest already accepted.
    await writeFile(path.join(w.work, "bundles", "v1", "index.mjs"), "export function createGraph() { return { changed: true }; }\n");
    const report = await w.tick();
    expect(report.result).toEqual({ kind: "blocked", reason: "bundle changed since add (loop add --replace to accept)" });
    expect(report.detail).toBe("the bundle's files changed since its version-only change 1.0.0 -> 1.0.1 was accepted");
    expect(w.evaluator.state.calls).toBe(1);
    expect((await w.loops.loopStatus("nightly") as LoopStatus).bundle).toMatchObject({ state: "changed", reason: expect.stringContaining("files changed") });
    // A replace accepts it as a fresh capture.
    await w.loops.addLoop(path.join(w.work, "loop.json"), { replace: true });
    expect((await w.tick()).result).toEqual({ kind: "decided" });
  });

  it("blocks the tick that accepted a version-only change when the code lands while the evaluator runs", async () => {
    const w = await world({}, stub(cands("a")));
    await w.writeManifest("1.0.1");
    w.evaluator.state.during = () => writeFile(path.join(w.work, "bundles", "v1", "index.mjs"), "export function createGraph() { return { changed: true }; }\n");
    const report = await w.tick();
    expect(report).toMatchObject({ result: { kind: "blocked", reason: "bundle changed during the tick" }, versionOnly: { from: "1.0.0", to: "1.0.1" }, decisions: [] });
    expect(report.detail).toMatch(/files changed during the tick/);
  });

  it("is not a version-only change when the code changed too: blocked as before", async () => {
    const w = await world();
    await writeFile(path.join(w.work, "bundles", "v1", "index.mjs"), "export function createGraph() { return { changed: true }; }\n");
    await w.writeManifest("1.0.1");
    expect((await w.loops.loopStatus("nightly") as LoopStatus).bundle.state).toBe("changed");
    expect((await w.tick()).result).toEqual({ kind: "blocked", reason: "bundle changed since add (loop add --replace to accept)" });
    expect(w.evaluator.state.calls).toBe(0);
    expect((await definitionOf(w)).bundle.version).toBe("1.0.0");
  });

  it.each([
    ["the topology", { stages: [{ id: "fix" }] }],
    ["a contract (the loop's reads)", { loop: { protocol: 1, reads: ["acme/list"] } }],
    ["a requirement", { requirements: { tools: ["go"] } }],
  ])("is not a version-only change when the manifest's %s changed: blocked as before", async (_what, extra) => {
    const w = await world();
    await w.writeManifest("1.0.1", extra);
    expect((await w.tick()).result).toEqual({ kind: "blocked", reason: "bundle changed since add (loop add --replace to accept)" });
    expect(w.evaluator.state.calls).toBe(0);
  });

  it("blocks as before for a capture made before the version-independent digest existed", async () => {
    const w = await world();
    const record = JSON.parse(await readFile(path.join(w.dir, "definition.json"), "utf8")) as { bundle: Record<string, unknown> };
    delete record.bundle.versionlessDigest;
    await writeFile(path.join(w.dir, "definition.json"), JSON.stringify(record, null, 2));
    await w.writeManifest("1.0.1");
    expect((await w.loops.loopStatus("nightly") as LoopStatus).bundle.state).toBe("changed");
    expect((await w.tick()).result).toEqual({ kind: "blocked", reason: "bundle changed since add (loop add --replace to accept)" });
    expect(w.evaluator.state.calls).toBe(0);
  });

  it("is accepted also when the link is repointed to another directory holding the same bundle at a new version", async () => {
    const w = await world({}, stub(cands("a")));
    await w.copyBundle("v2", "1.0.1");
    await w.repoint("v2");
    const report = await w.tick();
    expect(report).toMatchObject({ result: { kind: "decided" }, versionOnly: { from: "1.0.0", to: "1.0.1" } });
    expect(w.evaluator.state.requests[0]!.bundle.path).toBe(path.join(w.work, "bundles", "v2"));
  });
});

describe("the bundle a tick pins", () => {
  it("hands the evaluator the resolved bundle directory and its verified digest", async () => {
    const w = await world();
    await w.tick();
    const [request] = w.evaluator.state.requests;
    expect(request!.bundle).toEqual({ path: await realpath(w.link), manifestDigest: sha(await readFile(w.manifest)), version: "1.0.0" });
    expect(request!.bundle.path).toBe(path.join(w.work, "bundles", "v1"));
    expect("pluginLink" in request!).toBe(false);
  });

  it("blocks, discards the candidates and logs no start when the link is repointed to another bundle while the evaluator runs", async () => {
    const w = await world({}, stub(cands("a", "b")));
    await w.copyBundle("v2", "2.0.0");
    w.evaluator.state.during = () => w.repoint("v2");
    const report = await w.tick();
    expect(report.result).toEqual({ kind: "blocked", reason: "bundle changed during the tick" });
    expect(report.decisions).toEqual([]);
    expect(report.bundleDigest).toBe(sha(await readFile(path.join(w.work, "bundles", "v1", "graphloom.manifest.json"))));
    const line = (await readFile(path.join(w.dir, "decisions.ndjson"), "utf8")).trim();
    expect(JSON.parse(line)).toMatchObject({ result: { kind: "blocked", reason: "bundle changed during the tick" }, decisions: [], started: 0 });
    expect(line).not.toContain('"start"');
    const file = JSON.parse(await readFile(path.join(w.dir, "ticks", `${report.tickId}.json`), "utf8")) as { decisions: unknown[]; transcript?: unknown };
    expect(file.decisions).toEqual([]);
  });

  it("blocks also when the link goes to an identical copy at another path (the path is pinned)", async () => {
    const w = await world({}, stub(cands("a")));
    await w.copyBundle("v3", "1.0.0");
    expect(sha(await readFile(path.join(w.work, "bundles", "v3", "graphloom.manifest.json")))).toBe(sha(await readFile(w.manifest)));
    w.evaluator.state.during = () => w.repoint("v3");
    expect((await w.tick()).result).toEqual({ kind: "blocked", reason: "bundle changed during the tick" });
  });

  it("blocks when the link disappears during the tick, and is blocked as missing when it dangles before it", async () => {
    const w = await world();
    w.evaluator.state.during = () => rm(w.link);
    expect((await w.tick()).result).toEqual({ kind: "blocked", reason: "bundle changed during the tick" });
    expect((await w.tick()).result).toEqual({ kind: "blocked", reason: "bundle missing" });
    expect(w.evaluator.state.calls).toBe(1);
    await symlink(path.join(w.work, "bundles", "nope"), w.link);
    expect((await w.tick()).result).toEqual({ kind: "blocked", reason: "bundle missing" });
  });

  it("decides normally when nothing moved", async () => {
    const w = await world({}, stub(cands("a")));
    expect((await w.tick()).result).toEqual({ kind: "decided" });
  });
});

describe("what a tick refuses", () => {
  it("a live tick of a disabled loop, an incomplete loop, an unknown loop, a bad name, and a host with no evaluator", async () => {
    const w = await world();
    expect((await refusal(w.loops.tickLoop("nightly", { dryRun: false })))).toMatchObject({ status: 409, message: expect.stringMatching(/loop nightly is disabled: a live tick needs graphloom loop enable nightly/) });
    expect((await refusal(w.loops.tickLoop("nope", { dryRun: true })))).toMatchObject({ status: 404 });
    expect((await refusal(w.loops.tickLoop("../x", { dryRun: true })))).toMatchObject({ status: 400 });
    await rm(path.join(w.dir, "profile.json"));
    expect((await refusal(w.tick()))).toMatchObject({ status: 409, message: expect.stringMatching(/incomplete.*profile\.json/) });
    expect(w.evaluator.state.calls).toBe(0);
    // The refusal released the slot: a repaired loop ticks.
    await w.loops.addLoop(path.join(w.base, "work", "loop.json"), { replace: true });
    expect((await w.tick()).result.kind).toBe("decided");
    const bare = createHubLoops({ directory: w.hubDir, hub: w.env.service.hub });
    expect((await refusal(bare.tickLoop("nightly", { dryRun: true })))).toMatchObject({ status: 503, message: EVALUATOR_UNWIRED });
  });

  it("allows one tick in flight per loop, and refuses rm and unpark meanwhile", async () => {
    const w = await world();
    const hold = gate();
    w.evaluator.state.gate = hold.promise;
    const first = await w.loops.startTick("nightly", { dryRun: true });
    expect(await refusal(w.loops.startTick("nightly", { dryRun: true }))).toMatchObject({ status: 409, message: expect.stringContaining(first.tickId) });
    expect(await refusal(w.loops.removeLoop("nightly"))).toMatchObject({ status: 409 });
    expect(await refusal(w.loops.unpark("nightly", "a"))).toMatchObject({ status: 409 });
    expect(await w.loops.tickStatus("nightly", first.tickId)).toMatchObject({ status: "running", tickId: first.tickId });
    hold.release();
    await vi_waitFor(async () => expect(await w.loops.tickStatus("nightly", first.tickId)).toMatchObject({ status: "done", result: { kind: "decided" } }));
    const second = await w.loops.startTick("nightly", { dryRun: true });
    expect(second.tickId).not.toBe(first.tickId);
    await vi_waitFor(async () => expect(await w.loops.tickStatus("nightly", second.tickId)).toMatchObject({ status: "done" }));
  });
});

async function vi_waitFor(check: () => Promise<void>, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    try { return await check(); } catch (error) { if (Date.now() > deadline) throw error; await new Promise((r) => setTimeout(r, 20)); }
  }
}

describe("the decision log and the tick files", () => {
  const line = (n: number) => `${JSON.stringify({ tickId: `t-old-${n}`, at: "2026-01-01T00:00:00Z", pad: "x".repeat(1000) })}\n`;

  it("rotates at 4 MiB keeping one previous file, and appends with mode 0600", async () => {
    const w = await world();
    const log = path.join(w.dir, "decisions.ndjson");
    const big = Array.from({ length: 4200 }, (_, i) => line(i)).join("");
    expect(Buffer.byteLength(big)).toBeGreaterThan(4 * 1024 * 1024);
    await writeFile(log, big, { mode: 0o644 });
    const report = await w.tick();
    expect(await readFile(`${log}.1`, "utf8")).toBe(big);
    const fresh = (await readFile(log, "utf8")).trimEnd().split("\n");
    expect(fresh).toHaveLength(1);
    expect(JSON.parse(fresh[0]!).tickId).toBe(report.tickId);
    expect((await stat(log)).mode & 0o777).toBe(0o600);
    // A second rotation replaces the one previous file; nothing older is kept.
    await writeFile(log, big);
    await w.tick();
    expect((await readdir(w.dir)).filter((n) => n.startsWith("decisions"))).toEqual(["decisions.ndjson", "decisions.ndjson.1"]);
    expect(await readFile(`${log}.1`, "utf8")).toBe(big);
    // The newest entries read across the rotation, newest first.
    const entries = (await w.loops.decisions("nightly", 3)).entries as Array<{ tickId: string }>;
    expect(entries).toHaveLength(3);
    expect(entries[0]!.tickId).toMatch(/^t-2026/);
    expect(entries[1]!.tickId).toBe("t-old-4199");
  });

  it("keeps a line under 64 KiB with at most 500 decisions, counting the ones it drops", async () => {
    const keys = Array.from({ length: 500 }, (_, i) => `${i}-${"s".repeat(280)}`);
    const w = await world({}, stub(cands(...keys)));
    const report = await w.tick();
    const raw = await readFile(path.join(w.dir, "decisions.ndjson"), "utf8");
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(64 * 1024);
    const entry = JSON.parse(raw.trim()) as { decisions: unknown[]; droppedDecisions: number; candidates: number };
    expect(entry.candidates).toBe(500);
    expect(entry.decisions.length + entry.droppedDecisions).toBe(500);
    expect(entry.droppedDecisions).toBeGreaterThan(0);
    expect(report.decisions).toHaveLength(entry.decisions.length);
    // The tick's own file keeps all of them.
    const file = JSON.parse(await readFile(path.join(w.dir, "ticks", `${report.tickId}.json`), "utf8")) as { decisions: unknown[] };
    expect(file.decisions).toHaveLength(500);
  });

  it("shortens a long reason to 512 characters", async () => {
    const w = await world({}, stub({ kind: "blocked", reason: "r".repeat(5000), transcript }));
    const report = await w.tick();
    expect(report.result.reason!.length).toBeLessThanOrEqual(512);
  });

  it("keeps the newest 50 tick files", async () => {
    const w = await world();
    const ids: string[] = [];
    for (let i = 0; i < 52; i++) ids.push((await w.tick()).tickId);
    const files = (await readdir(path.join(w.dir, "ticks"))).sort();
    expect(files).toHaveLength(50);
    expect(files).toEqual(ids.slice(2).map((id) => `${id}.json`).sort());
    // A pruned tick is gone from memory and disk; a kept one reads back.
    expect(await refusal(w.loops.tickStatus("nightly", ids[0]!))).toMatchObject({ status: 404 });
    expect(await w.loops.tickStatus("nightly", ids[51]!)).toMatchObject({ status: "done", tickId: ids[51] });
    expect((await readdir(w.dir)).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  }, 60_000);

  it("reads a finished tick from its file after a restart, and bounds the decisions reply", async () => {
    const w = await world();
    const report = await w.tick();
    const fresh = createHubLoops({ directory: w.hubDir, hub: w.env.service.hub, evaluate: w.evaluator.evaluate });
    expect(await fresh.tickStatus("nightly", report.tickId)).toMatchObject({ status: "done", tickId: report.tickId, result: { kind: "decided" } });
    for (const limit of [0, 51, 1.5, Number.NaN]) expect(await refusal(w.loops.decisions("nightly", limit)), String(limit)).toMatchObject({ status: 400 });
    expect(await refusal(w.loops.decisions("nope", 5))).toMatchObject({ status: 404 });
    expect(await refusal(w.loops.tickStatus("nightly", "not-a-tick"))).toMatchObject({ status: 400 });
  });

  it("refuses a log that is a link, without following it", async () => {
    const w = await world();
    await writeFile(path.join(w.base, "victim"), "keep");
    await symlink(path.join(w.base, "victim"), path.join(w.dir, "decisions.ndjson"));
    await expect(w.tick()).rejects.toThrow();
    expect(await readFile(path.join(w.base, "victim"), "utf8")).toBe("keep");
  });
});

describe("status after ticks", () => {
  it("reports the latest decision per subject and the live count", async () => {
    const w = await world({}, stub(cands("a", "b")));
    await w.tick();
    w.evaluator.state.next = cands("b");
    await w.tick();
    const status = await w.loops.loopStatus("nightly") as LoopStatus;
    expect(status.liveRuns).toBe(0);
    expect(Object.keys(status.latest).sort()).toEqual(["a", "b"]);
    expect(status.latest.a).toMatchObject({ action: "start", key: "loop:nightly:a:0" });
    expect(status.latest.b!.tickId).not.toBe(status.latest.a!.tickId);
  });
});

describe("unpark", () => {
  async function recorded(w: Awaited<ReturnType<typeof world>>, subject = "a") {
    const store = await LoopStore.open(w.dir);
    await store.intent(subject, `loop:nightly:${subject}:0`, "2026-11-30T09:00:00Z");
    await store.started(`loop:nightly:${subject}:0`, "run-1");
    await store.close();
  }
  it("refuses a subject the loop never recorded", async () => {
    const w = await world();
    expect(await refusal(w.loops.unpark("nightly", "a"))).toMatchObject({ status: 404, message: expect.stringContaining("unknown subject") });
    expect((await readdir(w.dir)).includes("state.json")).toBe(false);
  });
  it("refuses a live key, allows a canceled one, and the next tick uses the new generation", async () => {
    const w = await world();
    await recorded(w);
    const run = await w.submit("loop:nightly:a:0");
    expect(await refusal(w.loops.unpark("nightly", "a"))).toMatchObject({ status: 409, message: expect.stringMatching(/loop:nightly:a:0 is still live \(queued\)/) });
    expect(JSON.parse(await readFile(path.join(w.dir, "state.json"), "utf8")).generations).toEqual({});
    await w.env.service.hub.cancel(run.id, { commandId: "c" });
    expect(await w.loops.unpark("nightly", "a")).toEqual({ name: "nightly", subject: "a", previousKey: "loop:nightly:a:0", key: "loop:nightly:a:1", generation: 1 });
    // The canceled run stopped the line (docs/design-loop.md section 8.1), and the unpark does not lift that: only a release does.
    expect((await w.tick()).decisions).toEqual([{ subject: "a", action: "skip", key: "loop:nightly:a:1", generation: 1, reason: "held by a (canceled)" }]);
    await w.loops.release("nightly", "tester");
    expect((await w.tick()).decisions).toEqual([{ subject: "a", action: "start", key: "loop:nightly:a:1", generation: 1 }]);
    // The writer lock was released: another writer can open the store.
    await (await LoopStore.open(w.dir)).close();
  });
  it("allows a key the hub never saw, and validates the subject", async () => {
    const w = await world();
    await recorded(w);
    expect((await w.loops.unpark("nightly", "a")).generation).toBe(1);
    for (const bad of ["", "x".repeat(513), "a\0b"]) expect(await refusal(w.loops.unpark("nightly", bad))).toMatchObject({ status: 400 });
  });
});

describe("the loop directory a tick writes into", () => {
  it("refuses a ticks/ that is a symbolic link: nothing is written or pruned outside, and the tick is blocked", async () => {
    const w = await world({}, stub(cands("a")));
    const elsewhere = path.join(w.base, "elsewhere");
    await mkdir(elsewhere);
    const victim = path.join(elsewhere, "t-20200101T000000Z-00000000.json");
    await writeFile(victim, "victim");
    for (let i = 0; i < 50; i++) await writeFile(path.join(elsewhere, `t-20250101T0000${String(i).padStart(2, "0")}Z-0000000${i % 10}.json`), "x");
    await symlink(elsewhere, path.join(w.dir, "ticks"));
    const report = await w.tick();
    expect(report.result).toMatchObject({ kind: "blocked", reason: expect.stringMatching(/^loop directory is not safe: .*ticks/) });
    expect(w.evaluator.state.calls).toBe(0);
    expect(await readdir(elsewhere)).toHaveLength(51);
    expect(await readFile(victim, "utf8")).toBe("victim");
    expect(await refusal(w.loops.tickStatus("nightly", "t-20200101T000000Z-00000000"))).toMatchObject({ status: 404 });
  });

  it("refuses a ticks that is a file, and creates the directory 0700 when absent", async () => {
    const w = await world();
    await writeFile(path.join(w.dir, "ticks"), "");
    expect((await w.tick()).result).toMatchObject({ kind: "blocked", reason: expect.stringMatching(/loop directory is not safe/) });
    await rm(path.join(w.dir, "ticks"));
    await w.tick();
    expect((await stat(path.join(w.dir, "ticks"))).mode & 0o777).toBe(0o700);
  });

  it("prunes only regular tick files, never a link or a directory with a tick file's name", async () => {
    const w = await world();
    const ticks = path.join(w.dir, "ticks");
    await mkdir(ticks);
    await writeFile(path.join(w.base, "outside"), "keep");
    await symlink(path.join(w.base, "outside"), path.join(ticks, "t-20200101T000000Z-aaaaaaaa.json"));
    await mkdir(path.join(ticks, "t-20200101T000001Z-bbbbbbbb.json"));
    for (let i = 0; i < 52; i++) await w.tick();
    expect((await stat(path.join(w.base, "outside"))).isFile()).toBe(true);
    expect((await stat(path.join(ticks, "t-20200101T000001Z-bbbbbbbb.json"))).isDirectory()).toBe(true);
    expect((await lstat(path.join(ticks, "t-20200101T000000Z-aaaaaaaa.json"))).isSymbolicLink()).toBe(true);
    expect((await readdir(ticks)).filter((n) => !n.startsWith("t-2020"))).toHaveLength(50);
  }, 60_000);

  it("removes this module's stray temporaries older than a minute, and nothing else", async () => {
    const w = await world();
    const ticks = path.join(w.dir, "ticks");
    await mkdir(ticks);
    const old = path.join(ticks, "t-20260101T000000Z-aaaaaaaa.json.0b9b5b0e-1c64-4b4f-9d5a-6c3f0f5a1111.tmp");
    const fresh = path.join(ticks, "t-20260101T000001Z-bbbbbbbb.json.0b9b5b0e-1c64-4b4f-9d5a-6c3f0f5a2222.tmp");
    const foreign = path.join(ticks, "notes.tmp");
    for (const f of [old, fresh, foreign]) await writeFile(f, "x");
    const longAgo = new Date(Date.now() - 3600_000);
    await utimes(old, longAgo, longAgo);
    await utimes(foreign, longAgo, longAgo);
    await w.tick();
    expect((await readdir(ticks)).filter((n) => n.endsWith(".tmp")).sort()).toEqual([path.basename(fresh), "notes.tmp"].sort());
  });

  it("prunes by file age, so a tick whose clock stepped back keeps its newest file", async () => {
    const w = await world();
    const ticks = path.join(w.dir, "ticks");
    await mkdir(ticks);
    for (let i = 0; i < 50; i++) {
      const f = path.join(ticks, `t-30000101T0000${String(i).padStart(2, "0")}Z-0000000${i % 10}.json`);
      await writeFile(f, "{}");
      const at = new Date(Date.now() - 3600_000 + i * 1000);
      await utimes(f, at, at);
    }
    const report = await w.tick(); // its id (2026...) sorts before every file above
    const names = await readdir(ticks);
    expect(names).toHaveLength(50);
    expect(names).toContain(`${report.tickId}.json`);
    expect(names).not.toContain("t-30000101T000000Z-00000000.json");
  });

  it("deletes the tick file when the log append fails, so a restart does not read back done", async () => {
    const w = await world();
    await writeFile(path.join(w.base, "victim"), "keep");
    await symlink(path.join(w.base, "victim"), path.join(w.dir, "decisions.ndjson"));
    await expect(w.tick()).rejects.toThrow();
    expect(await readdir(path.join(w.dir, "ticks"))).toEqual([]);
    expect(await readFile(path.join(w.base, "victim"), "utf8")).toBe("keep");
  });
});

describe("bounds and prefixes", () => {
  it("keeps at most 200 finished ticks in memory across loops, the newest surviving", async () => {
    const w = await world();
    const names = ["l1", "l2", "l3", "l4", "l5"];
    for (const n of names) await w.addOther(n);
    const ids: Array<[string, string]> = [];
    for (let i = 0; i < 42; i++) for (const n of names) ids.push([n, (await w.loops.tickLoop(n, { dryRun: true })).tickId]);
    expect(ids).toHaveLength(210);
    // The files would answer for any of them: remove them, so only the memory can.
    for (const n of names) await rm(path.join(w.hubDir, "loops", n, "ticks"), { recursive: true });
    let known = 0;
    for (const [n, id] of ids) if ((await refusal(w.loops.tickStatus(n, id))) === undefined) known++;
    expect(known).toBe(200);
    for (const [n, id] of ids.slice(-200)) expect(await w.loops.tickStatus(n, id), id).toMatchObject({ status: "done" });
    expect(await refusal(w.loops.tickStatus(ids[0]![0], ids[0]![1]))).toMatchObject({ status: 404 });
  }, 120_000);

  it("counts live runs under `loop:<name>:` with the trailing colon: loop ab's runs are not loop a's", async () => {
    const w = await world();
    await w.addOther("a", { maxStartsPerTick: 5, maxLiveRuns: 1, maxStartsPerDay: 5 });
    await w.addOther("ab");
    await w.submit("loop:ab:x:0");
    w.evaluator.state.next = cands("y");
    const report = await w.loops.tickLoop("a", { dryRun: true });
    expect(report.decisions).toEqual([{ subject: "y", action: "start", key: "loop:a:y:0", generation: 0 }]);
    expect(((await w.loops.loopStatus("a")) as LoopStatus).liveRuns).toBe(0);
    expect(((await w.loops.loopStatus("ab")) as LoopStatus).liveRuns).toBe(1);
  });
});

describe("unpark warnings", () => {
  it("warns that a blocked key's old submission can still be resumed, and says to cancel it first", async () => {
    const w = await world();
    const store = await LoopStore.open(w.dir);
    await store.intent("a", "loop:nightly:a:0", "2026-11-30T09:00:00Z");
    await store.started("loop:nightly:a:0", "run-1");
    await store.close();
    const hub = { countLive: () => 0, lookupKey: () => ({ id: "s-123", runId: "hub-1", state: "blocked" as const, archived: false }) };
    const loops = createHubLoops({ directory: w.hubDir, hub, evaluate: w.evaluator.evaluate });
    const reply = await loops.unpark("nightly", "a");
    expect(reply).toMatchObject({ generation: 1, key: "loop:nightly:a:1" });
    expect(reply.warnings).toEqual([expect.stringMatching(/loop:nightly:a:0 is blocked in the hub and can still be resumed.*hub cancel s-123/)]);
    const failed = createHubLoops({ directory: w.hubDir, hub: { ...hub, lookupKey: () => ({ id: "s-9", runId: "r", state: "failed" as const, archived: false }) } });
    expect((await failed.unpark("nightly", "a")).warnings).toBeUndefined();
  });

  it("prints each warning in the CLI", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gl-loop-fake-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const socket = path.join(dir, "s.sock");
    const server = createServer((_req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ name: "n", subject: "a", previousKey: "loop:n:a:0", key: "loop:n:a:1", generation: 1, warnings: ["old one can still be resumed; hub cancel s-1 first"] })); });
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    cleanups.push(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));
    const out: string[] = [];
    expect(await loopCommand(["unpark", "n", "a", "--socket", socket], (l) => out.push(l), () => undefined)).toBe(0);
    expect(out.join("\n")).toMatch(/generation 1, the next run key is loop:n:a:1 \(was loop:n:a:0\)\nwarning: old one can still be resumed; hub cancel s-1 first$/);
  });
});

const janitor = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "examples", "plugins", "hub-janitor");

describe("the routes and the CLI on a real hub", () => {
  async function served(evaluator = stub()) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gl-loop-tick-http-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await mkdir(path.join(dir, "plugins"));
    await symlink(janitor, path.join(dir, "plugins", "hub-janitor"));
    const file = path.join(dir, "hub-housekeeping.json");
    await writeFile(file, JSON.stringify({ name: "hub-housekeeping", every: "1d", graph: "hub-janitor", profile: "default", sink: "hub", limits: { maxLiveRuns: 1, maxStartsPerDay: 1 }, task: { request: "Housekeeping for {key}." } }));
    const env = await socketEnvironment(cleanups, 0, undefined, undefined, undefined, undefined, { loopEvaluate: evaluator.evaluate });
    await hubRequest("POST", "/v1/loops", { definitionPath: file }, env.socket);
    const run = async (argv: string[], timing = { pollMs: 10, timeoutMs: 5000 }) => {
      const out: string[] = [], err: string[] = [];
      const code = await loopCommand([...argv, "--socket", env.socket], (l) => out.push(l), (l) => err.push(l), timing);
      return { code, out, err };
    };
    const wait = async (id: string) => {
      let reply!: TickStatusReply;
      await vi_waitFor(async () => { reply = await hubRequest<TickStatusReply>("GET", `/v1/loops/hub-housekeeping/ticks/${id}`, undefined, env.socket); expect(reply.status).not.toBe("running"); });
      return reply;
    };
    return { env, evaluator, run, wait, loopDir: path.join(env.directory, "loops", "hub-housekeeping") };
  }
  const status = (p: Promise<unknown>) => p.then(() => 200, (e: { status: number }) => e.status);

  it("accepts a release-style version bump of the shipped hub-janitor bundle: status says so, the tick takes it, and no block is raised", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gl-loop-version-only-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const bundle = path.join(dir, "bundle");
    await cp(janitor, bundle, { recursive: true, filter: (source) => path.basename(source) !== "node_modules" });
    const own = JSON.parse(await readFile(path.join(bundle, "graphloom.manifest.json"), "utf8")) as { version: string };
    /** What a release's bump writes (docs/design-release.md section 6): the manifest's version and digests, package.json, the lockfile's own and local versions, the GRAPH_VERSION declarations. */
    const bump = async (from: string, to: string, sdk: string) => {
      const edit = async (rel: string, change: (text: string) => string) => { const file = path.join(bundle, rel); await writeFile(file, change(await readFile(file, "utf8"))); };
      for (const rel of ["src/constants.ts", "dist/constants.js", "dist/constants.d.ts"]) await edit(rel, (t) => t.replace(`GRAPH_VERSION = "${from}"`, `GRAPH_VERSION = "${to}"`));
      await edit("package.json", (t) => { const v = JSON.parse(t) as Record<string, unknown>; v.version = to; return `${JSON.stringify(v, null, 2)}\n`; });
      await edit("package-lock.json", (t) => {
        const v = JSON.parse(t) as { packages: Record<string, { version?: string }> };
        for (const [key, entry] of Object.entries(v.packages)) if (!key.includes("node_modules/") && key !== "") entry.version = sdk;
        return `${JSON.stringify(v, null, 2)}\n`;
      });
      await edit("graphloom.manifest.json", (t) => { const v = JSON.parse(t) as { version: string; digests: Record<string, unknown> }; v.version = to; v.digests = { ...v.digests, sourceTree: sha(`${to} tree`) }; return `${JSON.stringify(v, null, 2)}\n`; });
    };
    // A version of its own first, so no other literal of the bundle equals it (the samples quote a hub version).
    await bump(own.version, "9.8.0", "0.2.39");
    await mkdir(path.join(dir, "plugins"));
    await symlink(bundle, path.join(dir, "plugins", "hub-janitor"));
    const file = path.join(dir, "hub-housekeeping.json");
    await writeFile(file, JSON.stringify({ name: "hub-housekeeping", every: "1d", graph: "hub-janitor", profile: "default", sink: "hub", limits: { maxLiveRuns: 1, maxStartsPerDay: 1 }, task: { request: "Housekeeping for {key}." } }));
    const evaluator = stub(cands("day:2026-11-30"));
    const env = await socketEnvironment(cleanups, 0, undefined, undefined, undefined, undefined, { loopEvaluate: evaluator.evaluate, loopTimer: { every: () => () => undefined } });
    await hubRequest("POST", "/v1/loops", { definitionPath: file }, env.socket);
    const run = async (...argv: string[]) => {
      const out: string[] = [];
      const code = await loopCommand([...argv, "--socket", env.socket], (l) => out.push(l), (l) => out.push(l), { pollMs: 10, timeoutMs: 5000 });
      return { code, text: out.join("\n") };
    };
    await bump("9.8.0", "9.8.1", "0.2.40");
    let r = await run("status", "hub-housekeeping");
    expect(r.text).toContain("bundle: version-only change 9.8.0 → 9.8.1 (code unchanged); the next tick accepts it");
    r = await run("tick", "hub-housekeeping", "--dry-run");
    expect(r).toMatchObject({ code: 0 });
    expect(r.text).toContain("decided: 1 to start, 0 skipped");
    expect(r.text).toContain("bundle: version-only change 9.8.0 → 9.8.1 (code unchanged); accepted automatically");
    r = await run("status", "hub-housekeeping");
    expect(r.text).toMatch(/bundle: version-only change 9\.8\.0 → 9\.8\.1 \(code unchanged\); accepted automatically at 20\d\d-/);
    expect(r.text).toMatch(/bundle: unchanged \(captured version 9\.8\.1/);
    const events = await hubRequest<{ events: Array<{ type: string }> }>("GET", "/v1/events/wait?all=1&until=moves&since=0&timeoutMs=0", undefined, env.socket);
    expect(events.events.filter((event) => event.type === "loop.blocked")).toEqual([]);
    // A real change at the next version still blocks, and raises the block.
    await bump("9.8.1", "9.8.2", "0.2.41");
    await writeFile(path.join(bundle, "dist", "constants.js"), `${await readFile(path.join(bundle, "dist", "constants.js"), "utf8")}\nexport const EXTRA = 1;\n`);
    r = await run("tick", "hub-housekeeping", "--dry-run");
    expect(r.text).toContain("blocked: bundle changed since add (loop add --replace to accept)");
  });

  it("answers 202 with a tick id, then the result, without writing state or submitting", async () => {
    const s = await served(stub(cands("day:2026-11-30")));
    const started = await hubRequest<{ tickId: string }>("POST", "/v1/loops/hub-housekeeping/tick", { dryRun: true }, s.env.socket);
    expect(started.tickId).toMatch(/^t-/);
    const done = await s.wait(started.tickId) as { status: "done" } & TickReport;
    expect(done).toMatchObject({ status: "done", dryRun: true, result: { kind: "decided" }, decisions: [{ subject: "day:2026-11-30", action: "start", key: "loop:hub-housekeeping:day:2026-11-30:0" }] });
    expect(await readdir(s.loopDir)).not.toContain("state.json");
    expect(s.env.service.hub.list().submissions).toEqual([]);
    const log = await hubRequest<{ entries: Array<{ tickId: string }> }>("GET", "/v1/loops/hub-housekeeping/decisions?limit=5", undefined, s.env.socket);
    expect(log.entries.map((e) => e.tickId)).toEqual([started.tickId]);
    expect((await hubRequest<LoopStatus>("GET", "/v1/loops/hub-housekeeping", undefined, s.env.socket)).latest).toMatchObject({ "day:2026-11-30": { action: "start" } });
  });

  it("validates bodies, ids and limits; a live tick of a disabled loop is refused; a second tick in flight is 409", async () => {
    const s = await served();
    const post = (route: string, body: unknown) => status(hubRequest("POST", route, body, s.env.socket));
    const get = (route: string) => status(hubRequest("GET", route, undefined, s.env.socket));
    // A body without dryRun is a live tick, which a disabled loop refuses.
    expect(await post("/v1/loops/hub-housekeeping/tick", {})).toBe(409);
    await expect(hubRequest("POST", "/v1/loops/hub-housekeeping/tick", { dryRun: false }, s.env.socket)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/is disabled/) });
    expect(await post("/v1/loops/hub-housekeeping/tick", { dryRun: "yes" })).toBe(400);
    expect(await post("/v1/loops/hub-housekeeping/tick", { dryRun: true, x: 1 })).toBe(400);
    expect(await post("/v1/loops/nope/tick", { dryRun: true })).toBe(404);
    expect(await get("/v1/loops/hub-housekeeping/ticks/nope")).toBe(400);
    expect(await get("/v1/loops/hub-housekeeping/ticks/t-20261130T100000Z-00000000")).toBe(404);
    for (const limit of ["0", "51", "abc", "-1", "1.5", "1000"]) expect(await get(`/v1/loops/hub-housekeeping/decisions?limit=${limit}`), limit).toBe(400);
    expect(await get("/v1/loops/hub-housekeeping/decisions")).toBe(200);
    expect(await get("/v1/loops/nope/decisions")).toBe(404);
    expect(await post("/v1/loops/hub-housekeeping/unpark", {})).toBe(400);
    expect(await post("/v1/loops/hub-housekeeping/unpark", { subject: "x", y: 1 })).toBe(400);
    expect(await post("/v1/loops/hub-housekeeping/unpark", { subject: "nobody" })).toBe(404);
    expect(await get("/v1/loops/hub-housekeeping/tick")).toBe(404);
    expect(await post("/v1/loops/hub-housekeeping/ticks/t-20261130T100000Z-00000000", {})).toBe(404);

    const hold = gate();
    s.evaluator.state.gate = hold.promise;
    const first = await hubRequest<{ tickId: string }>("POST", "/v1/loops/hub-housekeeping/tick", { dryRun: true }, s.env.socket);
    expect(await post("/v1/loops/hub-housekeeping/tick", { dryRun: true })).toBe(409);
    expect(await post("/v1/loops/hub-housekeeping/remove", {})).toBe(409);
    expect(await hubRequest("GET", `/v1/loops/hub-housekeeping/ticks/${first.tickId}`, undefined, s.env.socket)).toMatchObject({ status: "running" });
    hold.release();
    expect((await s.wait(first.tickId)).status).toBe("done");
  });

  it("a hub whose driver cannot contain the evaluator blocks the tick (fails closed), and runs nothing", async () => {
    const env = await socketEnvironment(cleanups, 0);
    const dir = await mkdtemp(path.join(os.tmpdir(), "gl-loop-tick-503-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await mkdir(path.join(dir, "plugins"));
    await symlink(janitor, path.join(dir, "plugins", "hub-janitor"));
    await writeFile(path.join(dir, "l.json"), JSON.stringify({ name: "l", every: "1d", graph: "hub-janitor", profile: "default", sink: "hub", limits: { maxLiveRuns: 1, maxStartsPerDay: 1 } }));
    await hubRequest("POST", "/v1/loops", { definitionPath: path.join(dir, "l.json") }, env.socket);
    const started = await hubRequest<{ tickId: string }>("POST", "/v1/loops/l/tick", { dryRun: true }, env.socket);
    let reply: { status: string; result?: { kind: string; reason: string } } = { status: "running" };
    for (let i = 0; i < 100 && reply.status === "running"; i++) { await new Promise((r) => setTimeout(r, 20)); reply = await hubRequest("GET", `/v1/loops/l/ticks/${started.tickId}`, undefined, env.socket); }
    expect(reply).toMatchObject({ status: "done", result: { kind: "blocked", reason: expect.stringMatching(/^evaluator failed: containment unavailable: this test driver has no contained runner/) } });
    expect(env.service.hub.list().submissions).toEqual([]);
  });

  it("unpark over the route and the CLI", async () => {
    const s = await served();
    const store = await LoopStore.open(s.loopDir);
    await store.intent("day:1", "loop:hub-housekeeping:day:1:0", "2026-11-30T09:00:00Z");
    await store.started("loop:hub-housekeeping:day:1:0", "run-1");
    await store.close();
    const sub = await s.env.service.hub.submit({ key: "loop:hub-housekeeping:day:1:0", requestDigest: sha("x"), input: fakeInput() });
    let r = await s.run(["unpark", "hub-housekeeping", "day:1"]);
    expect(r.code).toBe(1);
    expect(r.err.join("\n")).toMatch(/graphloom loop unpark: loop:hub-housekeeping:day:1:0 is still live \(queued\)/);
    await s.env.service.hub.cancel((sub as { id: string }).id, { commandId: "c" });
    r = await s.run(["unpark", "hub-housekeeping", "day:1"]);
    expect(r).toMatchObject({ code: 0, out: ["unparked day:1 in loop hub-housekeeping: generation 1, the next run key is loop:hub-housekeeping:day:1:1 (was loop:hub-housekeeping:day:1:0)"] });
    const json = await s.run(["unpark", "hub-housekeeping", "day:1", "--json"]);
    expect(JSON.parse(json.out[0]!) as LoopUnparkReply).toMatchObject({ generation: 2 });
    for (const argv of [["unpark", "hub-housekeeping"], ["unpark"], ["unpark", "a", "b", "c"]]) expect((await s.run(argv)).code, argv.join(" ")).toBe(1);
  });

  it("loop tick --dry-run prints the outcome, and --json the reply", async () => {
    const s = await served(stub(cands("a", "b")));
    let r = await s.run(["tick", "hub-housekeeping", "--dry-run"]);
    expect(r.code).toBe(0);
    const text = r.out.join("\n");
    expect(text).toMatch(/^dry-run tick t-\S+ of loop hub-housekeeping at 20\d\d-.*: decided: 1 to start, 1 skipped\nbundle version .*, manifest [0-9a-f]{12}\n {2}would start a \(loop:hub-housekeeping:a:0\)\n {2}skip {8}b \(loop:hub-housekeeping:b:0\): maxStartsPerTick reached/);
    expect(text).toMatch(/nothing was written to the loop's state or submitted$/);
    r = await s.run(["tick", "hub-housekeeping", "--dry-run", "--json"]);
    expect(JSON.parse(r.out[0]!)).toMatchObject({ status: "done", dryRun: true, result: { kind: "decided" } });
    s.evaluator.state.next = { kind: "deferred", until: "2026-12-01T00:00:00Z", reason: "rate limit", transcript };
    expect((await s.run(["tick", "hub-housekeeping", "--dry-run"])).out[0]!.split("\n")[0]).toMatch(/: deferred until 2026-12-01T00:00:00Z: rate limit$/);
    s.evaluator.state.next = { kind: "blocked", reason: "hook failed", transcript };
    expect((await s.run(["tick", "hub-housekeeping", "--dry-run"])).out[0]!.split("\n")[0]).toMatch(/: blocked: hook failed$/);
    s.evaluator.state.next = { kind: "refused", reason: "nope", transcript };
    expect((await s.run(["tick", "hub-housekeeping", "--dry-run"])).out[0]!.split("\n")[0]).toMatch(/: refused: nope$/);
    const log = await s.run(["decisions", "hub-housekeeping", "--limit", "2"]);
    expect(log.code).toBe(0);
    expect(log.out.join("\n").split("\n").filter((l) => /^20\d\d-\S+ t-/.test(l))).toHaveLength(2);
    expect(JSON.parse((await s.run(["decisions", "hub-housekeeping", "--json"])).out[0]!).entries).toHaveLength(5);
    expect((await s.run(["status", "hub-housekeeping"])).out.join("\n")).toMatch(/starts today: 0, live runs: 0\n.*\n.*\nlatest decision per subject:\n {2}a: start at /);
  });

  it("loop tick without --dry-run asks the hub (a live tick); a missing hub and a slow tick fail cleanly", async () => {
    const out: string[] = [], err: string[] = [];
    expect(await loopCommand(["tick", "x", "--socket", "/nonexistent/hub.sock"], (l) => out.push(l), (l) => err.push(l))).toBe(1);
    expect(err.join("\n")).toMatch(/^graphloom loop tick: cannot reach hub/);
    const refused = await served();
    const live = await refused.run(["tick", "hub-housekeeping"]);
    expect(live.code).toBe(1);
    expect(live.err.join("\n")).toMatch(/loop hub-housekeeping is disabled: a live tick needs graphloom loop enable hub-housekeeping/);
    const s = await served();
    const hold = gate();
    s.evaluator.state.gate = hold.promise;
    const slow = await s.run(["tick", "hub-housekeeping", "--dry-run"], { pollMs: 10, timeoutMs: 150 });
    expect(slow.code).toBe(1);
    expect(slow.err.join("\n")).toMatch(/has not finished after \d+ s; it keeps running in the hub/);
    hold.release();
    await vi_waitFor(async () => expect((await hubRequest<{ entries: unknown[] }>("GET", "/v1/loops/hub-housekeeping/decisions", undefined, s.env.socket)).entries).toHaveLength(1));
    const none = await loopCommand(["tick", "hub-housekeeping", "--dry-run", "--socket", "/nonexistent/hub.sock"], () => undefined, (l) => err.push(l));
    expect(none).toBe(1);
    expect(err.join("\n")).toMatch(/cannot reach hub/);
    for (const argv of [["tick"], ["tick", "a", "b", "--dry-run"], ["decisions", "a", "--limit", "0"], ["decisions", "a", "--limit", "51"], ["decisions", "a", "--limit", "x"], ["list", "--dry-run"], ["status", "a", "--limit", "3"]]) {
      expect(await loopCommand([...argv, "--socket", s.env.socket], () => undefined, () => undefined), argv.join(" ")).toBe(1);
    }
  });

  it("--help names the new commands", async () => {
    const out: string[] = [];
    expect(await loopCommand(["tick", "--help"], (l) => out.push(l), () => undefined)).toBe(0);
    const text = out.join("\n");
    for (const line of ["graphloom loop tick <name> [--dry-run] [--socket <path>] [--json]", "graphloom loop enable <name> [--dry-run|--rehearsal] [--socket <path>] [--json]", "graphloom loop disable <name> [--socket <path>] [--json]", "graphloom loop disable --all [--socket <path>] [--json]", "graphloom loop decisions <name> [--limit <n>] [--socket <path>] [--json]", "graphloom loop unpark <name> <subject> [--socket <path>] [--json]"]) expect(text).toContain(line);
  });
});
