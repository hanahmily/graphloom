// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, readdir as ls, realpath, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LoopStore } from "@graphloom/loop";
import { parseTaskYaml } from "@graphloom/controller";
import { HubHttpError } from "../src/hub-client.js";
import { runtimeProtectedDirectories } from "../src/hub-server.js";
import { composeLoopTask, createHubLoops, parseControl, MAX_LOOP_DEFINITION_BYTES, MAX_LOOP_PROFILE_BYTES, type HubLoops, type LoopStatus } from "../src/hub-loops.js";

const NOW = new Date("2026-11-30T10:00:00Z");
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const cleanups: Array<() => Promise<void>> = [];
let hubDir: string;
let loopDir: string;
beforeEach(async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), "gl-hub-loops-"));
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  hubDir = path.join(base, "hub");
  loopDir = path.join(base, "work");
  await mkdir(hubDir, { mode: 0o700 });
  await mkdir(loopDir);
});
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

interface BundleOptions { loop?: unknown | null; repository?: string | null; version?: string }
/** A bundle at <dir>/plugins/<graph>; `loop: null` and `repository: null` leave the key out. */
async function bundle(graph: string, options: BundleOptions = {}, dir = loopDir): Promise<string> {
  const target = path.join(dir, "plugins", graph);
  await mkdir(target, { recursive: true });
  await writeFile(path.join(target, "index.mjs"), "export function createGraph() { return {}; }\n");
  const loop = options.loop === undefined ? { protocol: 1, reads: [] } : options.loop;
  const repository = options.repository === undefined ? "none" : options.repository;
  await writeFile(path.join(target, "graphloom.manifest.json"), JSON.stringify({
    graphId: graph, version: options.version ?? "1.0.0", sdkProtocol: 1, entryPoints: { createGraph: "./index.mjs" },
    ...(repository !== null ? { repository } : {}), ...(loop !== null ? { loop } : {}),
  }));
  return target;
}
const definitionValue = (over: Record<string, unknown> = {}) => ({ name: "nightly", every: "1d", graph: "g", profile: "p", sink: "hub", limits: { maxLiveRuns: 1, maxStartsPerDay: 1 }, ...over });
async function profile(value: unknown = { name: "p", apply: false }, name = "p"): Promise<string> {
  await mkdir(path.join(loopDir, "profiles"), { recursive: true });
  const file = path.join(loopDir, "profiles", `${name}.json`);
  await writeFile(file, typeof value === "string" ? value : JSON.stringify(value));
  return file;
}
async function definition(over: Record<string, unknown> = {}, file = "loop.json"): Promise<string> {
  const target = path.join(loopDir, file);
  await writeFile(target, JSON.stringify(definitionValue(over)));
  return target;
}
/** The usual loop: bundle g, profile p, definition nightly. */
async function world(): Promise<string> {
  await bundle("g");
  await profile();
  return definition();
}
const loopsDir = () => path.join(hubDir, "loops");
const make = (extra: Partial<Parameters<typeof createHubLoops>[0]> = {}): HubLoops => createHubLoops({ directory: hubDir, now: () => NOW, ...extra });
async function status(loops: HubLoops, name = "nightly"): Promise<LoopStatus> {
  const reply = await loops.loopStatus(name);
  if (!reply.complete) throw new Error(`incomplete: ${reply.reason}`);
  return reply;
}
const refusal = async (promise: Promise<unknown>) => promise.then(() => undefined, (error: unknown) => error as HubHttpError);

describe("capture layout", () => {
  it("writes the definition record, the profile bytes and the disabled control file, privately, with no temporary files", async () => {
    const file = await world();
    const bytes = await readFile(file);
    const loops = make();
    const reply = await loops.addLoop(file);
    expect(reply).toMatchObject({ created: true, replaced: false, unchanged: false });
    const dir = path.join(loopsDir(), "nightly");
    expect((await readdir(dir)).sort()).toEqual(["definition.json", "ledger.json", "loop.json", "profile.json"]);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(loopsDir())).mode & 0o777).toBe(0o700);
    for (const name of await readdir(dir)) expect((await stat(path.join(dir, name))).mode & 0o777).toBe(0o600);
    expect(await readFile(path.join(dir, "profile.json"), "utf8")).toBe(await readFile(path.join(loopDir, "profiles", "p.json"), "utf8"));
    const record = JSON.parse(await readFile(path.join(dir, "definition.json"), "utf8"));
    expect(record).toMatchObject({
      schema: "graphloom-loop-definition-v1", definition: definitionValue(), definitionDigest: sha(bytes), source: file, loopDir,
      pluginLink: path.join(loopDir, "plugins", "g"), profile: { name: "p", source: path.join(loopDir, "profiles", "p.json"), digest: sha(await readFile(path.join(loopDir, "profiles", "p.json"))) },
      bundle: { manifestDigest: sha(await readFile(path.join(loopDir, "plugins", "g", "graphloom.manifest.json"))), version: "1.0.0" }, capturedAt: NOW.toISOString(),
    });
    expect(JSON.parse(await readFile(path.join(dir, "loop.json"), "utf8"))).toEqual({ schema: "graphloom-loop-control-v1", enabled: false, mode: "live" });
  });

  it("keeps the plugin link unresolved: a symlinked bundle is recorded by its link, not its target", async () => {
    const target = await bundle("real", {}, path.join(loopDir, "elsewhere"));
    await mkdir(path.join(loopDir, "plugins"), { recursive: true });
    await symlink(target, path.join(loopDir, "plugins", "g"));
    await writeFile(path.join(target, "graphloom.manifest.json"), (await readFile(path.join(target, "graphloom.manifest.json"), "utf8")).replace('"real"', '"g"'));
    await profile();
    const reply = await make().addLoop(await definition());
    expect(reply.loop.pluginLink).toBe(path.join(loopDir, "plugins", "g"));
    expect(reply.loop.bundle.state).toBe("unchanged");
  });

  it("finds the profile in the loop directory first, then in the bundle's own profiles", async () => {
    await bundle("g");
    await mkdir(path.join(loopDir, "plugins", "g", "profiles"));
    await writeFile(path.join(loopDir, "plugins", "g", "profiles", "p.json"), '{"from":"bundle"}');
    const file = await definition();
    const loops = make();
    await loops.addLoop(file);
    expect(await readFile(path.join(loopsDir(), "nightly", "profile.json"), "utf8")).toBe('{"from":"bundle"}');
    await profile({ from: "loop" });
    await loops.addLoop(file, { replace: true });
    expect(await readFile(path.join(loopsDir(), "nightly", "profile.json"), "utf8")).toBe('{"from":"loop"}');
  });

  it("is idempotent for the same bytes and refuses different bytes unless replaced", async () => {
    const file = await world();
    const loops = make({ now: () => NOW });
    await loops.addLoop(file);
    const before = await readFile(path.join(loopsDir(), "nightly", "definition.json"), "utf8");
    const again = await loops.addLoop(file);
    expect(again).toMatchObject({ created: false, replaced: false, unchanged: true });
    expect(await readFile(path.join(loopsDir(), "nightly", "definition.json"), "utf8")).toBe(before);
    // Same bytes while the profile changed on disk: still unchanged, the capture is not refreshed.
    await profile({ name: "p", apply: true });
    expect((await loops.addLoop(file)).unchanged).toBe(true);
    expect(JSON.parse(await readFile(path.join(loopsDir(), "nightly", "profile.json"), "utf8")).apply).toBe(false);

    await definition({ every: "2d" });
    const error = await refusal(loops.addLoop(file));
    expect(error).toBeInstanceOf(HubHttpError);
    expect(error).toMatchObject({ status: 409 });
    expect(error!.message).toMatch(/different definition.*--replace/);
    expect(await readFile(path.join(loopsDir(), "nightly", "definition.json"), "utf8")).toBe(before);

    const replaced = await loops.addLoop(file, { replace: true });
    expect(replaced).toMatchObject({ created: false, replaced: true, unchanged: false });
    expect(replaced.loop.every).toBe("2d");
    expect(JSON.parse(await readFile(path.join(loopsDir(), "nightly", "profile.json"), "utf8")).apply).toBe(true);
  });

  it("a replace keeps state.json and the control file, and a new loop starts disabled", async () => {
    const file = await world();
    const loops = make();
    expect((await loops.addLoop(file)).loop.enabled).toBe(false);
    const store = await LoopStore.open(path.join(loopsDir(), "nightly"));
    await store.intent("day:2026-11-29", "loop:nightly:day:2026-11-29:0", "2026-11-29T01:00:00Z");
    await store.started("loop:nightly:day:2026-11-29:0", "run-1");
    await store.unpark("day:2026-11-29");
    await store.close();
    const stateBefore = await readFile(path.join(loopsDir(), "nightly", "state.json"), "utf8");
    // A later release flips the control file; a replace must not undo it.
    await writeFile(path.join(loopsDir(), "nightly", "loop.json"), JSON.stringify({ schema: "graphloom-loop-control-v1", enabled: true, mode: "dry-run" }));
    await definition({ every: "3d" });
    const reply = await loops.addLoop(file, { replace: true });
    expect(reply.loop).toMatchObject({ every: "3d", enabled: true, mode: "dry-run" });
    expect(await readFile(path.join(loopsDir(), "nightly", "state.json"), "utf8")).toBe(stateBefore);
    expect(reply.loop.generations).toEqual({ "day:2026-11-29": 1 });
  });

  it("replace on a name that does not exist just adds it", async () => {
    const reply = await make().addLoop(await world(), { replace: true });
    expect(reply).toMatchObject({ created: true, replaced: false });
  });
});

describe("what add refuses, before writing anything", () => {
  const exists = async () => (await readdir(hubDir)).includes("loops") ? (await readdir(loopsDir())).filter((n) => !n.startsWith(".")) : [];

  it.each([["required"], [null]])("a graph whose repository is %s, when no repository resolves, naming what was tried", async (repository) => {
    await bundle("g", { repository });
    await profile({ name: "p", project: "acme/widgets" });
    const error = await refusal(make({ repositories: async () => ({ "acme/other": "/x" }) }).addLoop(await definition()));
    expect(error).toMatchObject({ status: 400 });
    expect(error!.message).toMatch(/^graph g needs a repository: no task repository resolves; tried: the loop file has no repo; the runner config's repositories map has no entry for project "acme\/widgets"; the loop file's directory .* is not inside a git repository;/);
    expect(await exists()).toEqual([]);
  });

  it("a graph whose repository is optional (a mode manifests do not accept yet)", async () => {
    await bundle("g", { repository: "optional" });
    await profile();
    expect(await refusal(make().addLoop(await definition()))).toMatchObject({ status: 400, message: expect.stringMatching(/"optional"/) });
    expect(await exists()).toEqual([]);
  });

  it("a bundle that cannot be looped", async () => {
    await bundle("g", { loop: null });
    await profile();
    const error = await refusal(make().addLoop(await definition()));
    expect(error).toMatchObject({ status: 400 });
    expect(error!.message).toMatch(/does not discover work: its manifest has no loop key/);
    expect(await exists()).toEqual([]);
  });

  it("a bundle declaring a loop protocol this release does not support", async () => {
    await bundle("g", { loop: { protocol: 2, reads: [] } });
    await profile();
    expect((await refusal(make().addLoop(await definition())))).toMatchObject({ status: 400 });
    expect(await exists()).toEqual([]);
  });

  it("a missing bundle", async () => {
    await profile();
    const error = await refusal(make().addLoop(await definition()));
    expect(error).toMatchObject({ status: 400 });
    expect(error!.message).toMatch(/no graph bundle g/);
    expect(await exists()).toEqual([]);
  });

  it("a bundle whose manifest names another graph", async () => {
    await bundle("other");
    await mkdir(path.join(loopDir, "plugins"), { recursive: true });
    await symlink(path.join(loopDir, "plugins", "other"), path.join(loopDir, "plugins", "g"));
    await profile();
    expect((await refusal(make().addLoop(await definition())))).toMatchObject({ status: 400 });
  });

  it("a missing profile", async () => {
    await bundle("g");
    const error = await refusal(make().addLoop(await definition()));
    expect(error).toMatchObject({ status: 400 });
    expect(error!.message).toMatch(/profile p was not found/);
    expect(await exists()).toEqual([]);
  });

  it.each([["not json", "{nope", /not valid JSON/], ["an array", "[]", /must be a JSON object/], ["null", "null", /must be a JSON object/], ["a string", '"x"', /must be a JSON object/]])("a profile that is %s", async (_n, body, rule) => {
    await bundle("g");
    await profile(body);
    const error = await refusal(make().addLoop(await definition()));
    expect(error).toMatchObject({ status: 400 });
    expect(error!.message).toMatch(rule);
    expect(await exists()).toEqual([]);
  });

  it("a profile that is a directory, a dangling link, or too large", async () => {
    await bundle("g");
    await mkdir(path.join(loopDir, "profiles", "p.json"), { recursive: true });
    expect((await refusal(make().addLoop(await definition())))).toMatchObject({ status: 400 });
    await rm(path.join(loopDir, "profiles", "p.json"), { recursive: true });
    await symlink(path.join(loopDir, "nowhere"), path.join(loopDir, "profiles", "p.json"));
    expect((await refusal(make().addLoop(await definition())))).toMatchObject({ status: 400 });
    await rm(path.join(loopDir, "profiles", "p.json"));
    await profile(JSON.stringify({ pad: "x".repeat(MAX_LOOP_PROFILE_BYTES) }));
    const error = await refusal(make().addLoop(await definition()));
    expect(error).toMatchObject({ status: 400 });
    expect(error!.message).toMatch(/more than 262144/);
    expect(await exists()).toEqual([]);
  });

  it("a definition that is relative, missing, too large, not JSON, not an object, or invalid", async () => {
    const loops = make();
    expect(await refusal(loops.addLoop("loop.json"))).toMatchObject({ status: 400, message: expect.stringMatching(/absolute/) });
    expect(await refusal(loops.addLoop(path.join(loopDir, "absent.json")))).toMatchObject({ status: 404 });
    expect(await refusal(loops.addLoop(loopDir))).toMatchObject({ status: 400, message: expect.stringMatching(/not a regular file/) });
    const big = path.join(loopDir, "big.json");
    await writeFile(big, " ".repeat(MAX_LOOP_DEFINITION_BYTES + 1));
    expect(await refusal(loops.addLoop(big))).toMatchObject({ status: 400, message: expect.stringMatching(/more than 65536/) });
    const yaml = path.join(loopDir, "loop.yaml");
    await writeFile(yaml, "name: nightly\nevery: 1d\n");
    expect(await refusal(loops.addLoop(yaml))).toMatchObject({ status: 400, message: expect.stringMatching(/not valid JSON/) });
    await writeFile(yaml, "[]");
    expect(await refusal(loops.addLoop(yaml))).toMatchObject({ status: 400, message: expect.stringMatching(/must be an object/) });
    await writeFile(yaml, JSON.stringify(definitionValue({ extra: 1 })));
    expect(await refusal(loops.addLoop(yaml))).toMatchObject({ status: 400, message: expect.stringMatching(/unknown property "extra"/) });
    expect(await exists()).toEqual([]);
  });

  it("names that are not plain directory names, for every operation", async () => {
    const loops = make();
    await world();
    for (const name of ["../x", "a/b", "..", ".", ".hidden", "", "a b", "x".repeat(65), "a:b"]) {
      expect(await refusal(loops.loopStatus(name)), name).toMatchObject({ status: 400 });
      expect(await refusal(loops.removeLoop(name)), name).toMatchObject({ status: 400 });
    }
    // The definition's own name is validated by the loop definition itself.
    for (const name of ["../x", "a/b", "a:b", ".."]) {
      const file = path.join(loopDir, "bad.json");
      await writeFile(file, JSON.stringify(definitionValue({ name })));
      expect(await refusal(loops.addLoop(file)), name).toMatchObject({ status: 400 });
    }
    expect(await exists()).toEqual([]);
  });

  it("a loop directory that is a symbolic link or a file", async () => {
    const file = await world();
    await mkdir(loopsDir(), { recursive: true, mode: 0o700 });
    const outside = path.join(path.dirname(hubDir), "outside");
    await mkdir(outside);
    await symlink(outside, path.join(loopsDir(), "nightly"));
    const loops = make();
    expect(await refusal(loops.addLoop(file))).toMatchObject({ status: 409, message: expect.stringMatching(/not a plain directory/) });
    expect(await refusal(loops.loopStatus("nightly"))).toMatchObject({ status: 409 });
    expect(await refusal(loops.removeLoop("nightly"))).toMatchObject({ status: 409 });
    expect(await readdir(outside)).toEqual([]);
    const listed = (await loops.listLoops()).loops;
    expect(listed).toEqual([{ name: "nightly", complete: false, reason: expect.stringMatching(/not a plain directory/) }]);
    await rm(path.join(loopsDir(), "nightly"));
    await writeFile(path.join(loopsDir(), "nightly"), "x");
    expect(await refusal(loops.addLoop(file))).toMatchObject({ status: 409 });
  });

  it("a loops directory that is a symbolic link", async () => {
    const file = await world();
    const outside = path.join(path.dirname(hubDir), "outside");
    await mkdir(outside);
    await symlink(outside, loopsDir());
    expect(await refusal(make().addLoop(file))).toMatchObject({ status: 500 });
    expect(await readdir(outside)).toEqual([]);
  });

  it("a new name beyond the loop cap", async () => {
    const file = await world();
    await mkdir(loopsDir(), { recursive: true, mode: 0o700 });
    for (let i = 0; i < 256; i += 1) await mkdir(path.join(loopsDir(), `l${i}`));
    expect(await refusal(make().addLoop(file))).toMatchObject({ status: 409, message: expect.stringMatching(/256 loops/) });
  });
});

describe("status and the bundle pin", () => {
  it("reports the definition, the captured bundle and an unchanged link", async () => {
    const file = await world();
    const loops = make();
    await loops.addLoop(file);
    const s = await status(loops);
    expect(s).toMatchObject({
      name: "nightly", complete: true, graph: "g", profile: "p", every: "1d", enabled: false, mode: "live", definitionDigest: sha(await readFile(file)),
      loopDir, source: file, liveRuns: null, latest: {}, startsToday: 0, generations: {}, capturedAt: NOW.toISOString(),
    });
    expect(s.definition.everyMs).toBe(86_400_000);
    expect(s.bundle).toMatchObject({ state: "unchanged", captured: { version: "1.0.0" }, current: { version: "1.0.0" } });
    expect(s.bundle.reason).toBeUndefined();
  });

  it("reports a changed manifest as changed and a removed bundle as missing, never as an error", async () => {
    const file = await world();
    const loops = make();
    await loops.addLoop(file);
    await bundle("g", { version: "1.1.0" });
    expect((await status(loops)).bundle).toMatchObject({ state: "version-only", captured: { version: "1.0.0" }, current: { version: "1.1.0" } });
    await bundle("g", { version: "1.1.0", loop: { protocol: 1, reads: ["acme/list"] } });
    const changed = await status(loops);
    expect(changed.bundle).toMatchObject({ state: "changed", captured: { version: "1.0.0" }, current: { version: "1.1.0" } });
    expect(changed.bundle.current!.manifestDigest).not.toBe(changed.bundle.captured.manifestDigest);
    await rm(path.join(loopDir, "plugins"), { recursive: true });
    const missing = await status(loops);
    expect(missing.bundle).toMatchObject({ state: "missing", captured: { version: "1.0.0" } });
    expect(missing.bundle.reason).toMatch(/no graph bundle g/);
    expect(missing.bundle.current).toBeUndefined();
    // A bundle that is back with the captured manifest is unchanged again.
    await bundle("g");
    expect((await status(loops)).bundle.state).toBe("unchanged");
  });

  it("counts today's starts (UTC) and lists generations from state.json without taking its lock", async () => {
    const file = await world();
    const loops = make();
    await loops.addLoop(file);
    const store = await LoopStore.open(path.join(loopsDir(), "nightly"));
    await store.intent("day:2026-11-29", "loop:nightly:day:2026-11-29:0", "2026-11-29T23:59:59Z");
    await store.started("loop:nightly:day:2026-11-29:0", "r0");
    await store.unpark("day:2026-11-29");
    await store.intent("day:2026-11-30", "loop:nightly:day:2026-11-30:0", "2026-11-30T00:00:00Z");
    // The store's lock is held while status reads.
    const s = await status(loops);
    await store.close();
    expect(s.startsToday).toBe(1);
    expect(s.generations).toEqual({ "day:2026-11-29": 1 });
  });

  it("reports an unreadable state.json as stateError, not as a failure", async () => {
    const file = await world();
    const loops = make();
    await loops.addLoop(file);
    await writeFile(path.join(loopsDir(), "nightly", "state.json"), "{nope");
    const s = await status(loops);
    expect(s.startsToday).toBeNull();
    expect(s.stateError).toMatch(/not valid JSON/);
  });

  it("unknown loops are 404", async () => {
    const loops = make();
    expect(await refusal(loops.loopStatus("nope"))).toMatchObject({ status: 404 });
    await mkdir(loopsDir(), { recursive: true, mode: 0o700 });
    expect(await refusal(loops.loopStatus("nope"))).toMatchObject({ status: 404 });
    expect(await loops.listLoops()).toEqual({ loops: [] });
  });

  it("lists loops by name, with enabled and mode", async () => {
    await bundle("g");
    await profile();
    const loops = make();
    await loops.addLoop(await definition({ name: "zeta" }, "z.json"));
    await loops.addLoop(await definition({ name: "alpha", every: "2h" }, "a.json"));
    const { loops: listed } = await loops.listLoops();
    expect(listed.map((l) => l.name)).toEqual(["alpha", "zeta"]);
    expect(listed[0]).toMatchObject({ complete: true, graph: "g", profile: "p", every: "2h", enabled: false, mode: "live" });
  });
});

describe("remove", () => {
  it("removes the definition, profile and control but keeps state.json, so a re-add keeps its generations", async () => {
    const file = await world();
    const loops = make();
    await loops.addLoop(file);
    const dir = path.join(loopsDir(), "nightly");
    const store = await LoopStore.open(dir);
    await store.intent("s", "loop:nightly:s:0", "2026-11-29T01:00:00Z");
    await store.started("loop:nightly:s:0", "r");
    await store.unpark("s");
    await store.close();
    const reply = await loops.removeLoop("nightly");
    expect(reply).toEqual({ name: "nightly", removed: true, stateKept: true });
    expect((await readdir(dir)).sort()).toEqual(["ledger.json", "state.json", "state.lock"]);
    expect((await loops.listLoops()).loops).toEqual([]);
    expect(await refusal(loops.loopStatus("nightly"))).toMatchObject({ status: 404 });
    expect(await refusal(loops.removeLoop("nightly"))).toMatchObject({ status: 404 });
    const again = await loops.addLoop(file);
    expect(again).toMatchObject({ created: true });
    expect(again.loop.generations).toEqual({ s: 1 });
  });

  it("keeps only the ledger when there is no state to keep", async () => {
    const file = await world();
    const loops = make();
    await loops.addLoop(file);
    expect(await loops.removeLoop("nightly")).toEqual({ name: "nightly", removed: true, stateKept: false });
    // The ledger sidecar stays, so the name still belongs to this graph.
    expect(await readdir(path.join(loopsDir(), "nightly"))).toEqual(["ledger.json"]);
    expect((await loops.listLoops()).loops).toEqual([]);
  });

  it("is refused while a tick is in flight, and removes nothing", async () => {
    const file = await world();
    let busy = true;
    const loops = make({ busy: (name) => busy && name === "nightly" });
    await loops.addLoop(file);
    expect(await refusal(loops.removeLoop("nightly"))).toMatchObject({ status: 409, message: expect.stringMatching(/tick in flight/) });
    expect((await status(loops)).complete).toBe(true);
    busy = false;
    expect((await loops.removeLoop("nightly")).removed).toBe(true);
  });
});

describe("a crash between capture files", () => {
  class Crash extends Error {}
  const crashAfter = (file: string) => make({ afterWrite: (written) => { if (written === file) throw new Crash(`crash after ${file}`); } });

  async function expectIncomplete(loops: HubLoops, rule: RegExp, file: string) {
    const listed = (await loops.listLoops()).loops;
    expect(listed).toEqual([{ name: "nightly", complete: false, reason: expect.stringMatching(rule) }]);
    const s = await loops.loopStatus("nightly");
    expect(s).toMatchObject({ complete: false });
    expect(await refusal(loops.addLoop(file))).toMatchObject({ status: 409, message: expect.stringMatching(/incomplete.*--replace/) });
  }

  it.each(["profile.json", "definition.json"])("a new loop crashing after %s never looks valid, and add --replace repairs it", async (after) => {
    const file = await world();
    await expect(crashAfter(after).addLoop(file)).rejects.toThrow(Crash);
    const loops = make();
    await expectIncomplete(loops, /loop\.json missing|definition\.json, loop\.json missing|missing/, file);
    const repaired = await loops.addLoop(file, { replace: true });
    expect(repaired.loop.complete).toBe(true);
    expect(repaired).toMatchObject({ created: false, replaced: true });
    expect(repaired.loop.enabled).toBe(false);
    expect((await readdir(path.join(loopsDir(), "nightly"))).sort()).toEqual(["definition.json", "ledger.json", "loop.json", "profile.json"]);
    expect((await loops.listLoops()).loops.map((l) => l.complete)).toEqual([true]);
  });

  it("a replace crashing after the new profile (old definition, new profile) reads as incomplete, not as a loop with a mismatched profile", async () => {
    const file = await world();
    await make().addLoop(file);
    await profile({ name: "p", apply: true });
    await definition({ every: "2d" });
    await expect(crashAfter("profile.json").addLoop(file, { replace: true })).rejects.toThrow(Crash);
    const loops = make();
    await expectIncomplete(loops, /profile\.json does not match the digest/, file);
    const repaired = await loops.addLoop(file, { replace: true });
    expect(repaired.loop).toMatchObject({ complete: true, every: "2d" });
  });

  it("a replace crashing after the new definition is a complete loop with the new capture", async () => {
    const file = await world();
    await make().addLoop(file);
    await definition({ every: "2d" });
    await expect(crashAfter("definition.json").addLoop(file, { replace: true })).rejects.toThrow(Crash);
    expect(await status(make())).toMatchObject({ every: "2d" });
  });

  it("a loop crashed mid-add can be removed, and a leftover temporary file is cleaned up", async () => {
    const file = await world();
    await expect(crashAfter("profile.json").addLoop(file)).rejects.toThrow(Crash);
    await writeFile(path.join(loopsDir(), "nightly", "definition.json.0000.tmp"), "half");
    const loops = make();
    expect((await loops.removeLoop("nightly")).removed).toBe(true);
    expect((await readdir(path.join(loopsDir(), "nightly"))).sort()).toEqual(["ledger.json"]);
  });

  it.each([
    ["a missing profile", async (dir: string) => rm(path.join(dir, "profile.json")), /profile\.json missing/],
    ["a missing definition", async (dir: string) => rm(path.join(dir, "definition.json")), /definition\.json missing/],
    ["a missing control file", async (dir: string) => rm(path.join(dir, "loop.json")), /loop\.json missing/],
    ["an edited profile", async (dir: string) => writeFile(path.join(dir, "profile.json"), '{"edited":true}'), /does not match the digest/],
    ["a truncated definition", async (dir: string) => writeFile(path.join(dir, "definition.json"), '{"schema":'), /definition\.json is not valid JSON/],
    ["a control file with an unknown property", async (dir: string) => writeFile(path.join(dir, "loop.json"), JSON.stringify({ schema: "graphloom-loop-control-v1", enabled: false, mode: "live", nextRunAt: "x" })), /unknown property "nextRunAt"/],
    ["a control file of another schema", async (dir: string) => writeFile(path.join(dir, "loop.json"), JSON.stringify({ schema: "graphloom-loop-control-v2", enabled: false, mode: "live" })), /schema/],
    ["a definition record naming another loop", async (dir: string) => {
      const record = JSON.parse(await readFile(path.join(dir, "definition.json"), "utf8"));
      record.definition.name = "other";
      await writeFile(path.join(dir, "definition.json"), JSON.stringify(record));
    }, /names loop "other"/],
    ["an oversized control file", async (dir: string) => writeFile(path.join(dir, "loop.json"), " ".repeat(20_000)), /more than 16384/],
    ["a profile that is a symbolic link", async (dir: string) => { const body = await readFile(path.join(dir, "profile.json")); await rm(path.join(dir, "profile.json")); await writeFile(path.join(dir, "..", "..", "real-profile"), body); await symlink(path.join(dir, "..", "..", "real-profile"), path.join(dir, "profile.json")); }, /profile\.json/],
  ])("%s makes the directory incomplete, never a loop", async (_name, damage, rule) => {
    const file = await world();
    const loops = make();
    await loops.addLoop(file);
    await damage(path.join(loopsDir(), "nightly"));
    const listed = (await loops.listLoops()).loops;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ name: "nightly", complete: false, reason: expect.stringMatching(rule) });
    expect(await loops.loopStatus("nightly")).toMatchObject({ complete: false });
    expect((await loops.addLoop(file, { replace: true })).loop.complete).toBe(true);
  });

  it("a directory holding only state.json is not a loop", async () => {
    await mkdir(path.join(loopsDir(), "ghost"), { recursive: true, mode: 0o700 });
    await writeFile(path.join(loopsDir(), "ghost", "state.json"), "{}");
    const loops = make();
    expect((await loops.listLoops()).loops).toEqual([]);
    expect(await refusal(loops.loopStatus("ghost"))).toMatchObject({ status: 404 });
  });
});

describe("the control file", () => {
  it("is validated strictly", () => {
    expect(parseControl(JSON.stringify({ schema: "graphloom-loop-control-v1", enabled: false, mode: "live" }))).toEqual({ schema: "graphloom-loop-control-v1", enabled: false, mode: "live" });
    for (const bad of ["{", "[]", "null", JSON.stringify({ schema: "graphloom-loop-control-v1", enabled: "no", mode: "live" }), JSON.stringify({ schema: "graphloom-loop-control-v1", enabled: false, mode: "fast" }), JSON.stringify({ schema: "graphloom-loop-control-v1", enabled: false })]) {
      expect(() => parseControl(bad), bad).toThrow();
    }
  });
});

describe("concurrency", () => {
  it("two simultaneous adds of the same loop leave one complete loop", async () => {
    const file = await world();
    const loops = make();
    const results = await Promise.all([loops.addLoop(file), loops.addLoop(file), loops.addLoop(file)]);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(results.filter((r) => r.unchanged)).toHaveLength(2);
    expect((await loops.listLoops()).loops.map((l) => l.complete)).toEqual([true]);
  });
});

// ---- review fixes ----

const TIMEOUT = 5000;
function mkfifo(file: string): string {
  const made = spawnSync("mkfifo", [file]);
  if (made.status !== 0) throw new Error(`mkfifo failed: ${made.stderr}`);
  return file;
}
/** Other file I/O in this process still works: a threadpool thread is not held by a FIFO. */
async function otherIoWorks(): Promise<void> {
  const probe = path.join(path.dirname(hubDir), "probe.txt");
  await writeFile(probe, "ok");
  expect(await readFile(probe, "utf8")).toBe("ok");
}

describe("files the caller names are never waited on or buffered (FIFO, device, huge)", () => {
  it("a FIFO as the definition path is refused promptly, even four at a time", { timeout: TIMEOUT }, async () => {
    const loops = make();
    const fifos = [0, 1, 2, 3].map((i) => mkfifo(path.join(loopDir, `def${i}.json`)));
    const errors = await Promise.all(fifos.map((f) => refusal(loops.addLoop(f))));
    for (const error of errors) expect(error).toMatchObject({ status: 400, message: expect.stringMatching(/not a regular file/) });
    await otherIoWorks();
  });

  it("a FIFO as the profile is refused and the loop's lock is not wedged", { timeout: TIMEOUT }, async () => {
    await bundle("g");
    await mkdir(path.join(loopDir, "profiles"));
    mkfifo(path.join(loopDir, "profiles", "p.json"));
    const loops = make();
    const file = await definition();
    expect(await refusal(loops.addLoop(file))).toMatchObject({ status: 400, message: expect.stringMatching(/not a regular file/) });
    expect(await refusal(loops.loopStatus("nightly"))).toMatchObject({ status: 404 });
    await otherIoWorks();
  });

  it("a FIFO as the manifest is refused at add; one swapped in after add reads as a missing bundle and does not wedge status or rm", { timeout: TIMEOUT }, async () => {
    const dir = await bundle("g");
    await profile();
    const file = await definition();
    const loops = make();
    await rm(path.join(dir, "graphloom.manifest.json"));
    mkfifo(path.join(dir, "graphloom.manifest.json"));
    expect(await refusal(loops.addLoop(file))).toMatchObject({ status: 400, message: expect.stringMatching(/not a regular file/) });
    await rm(path.join(dir, "graphloom.manifest.json"));
    await bundle("g");
    await loops.addLoop(file);
    await rm(path.join(dir, "graphloom.manifest.json"));
    mkfifo(path.join(dir, "graphloom.manifest.json"));
    const s = await status(loops);
    expect(s.bundle).toMatchObject({ state: "missing", reason: expect.stringMatching(/not a regular file/) });
    expect((await loops.removeLoop("nightly")).removed).toBe(true);
    await otherIoWorks();
  });

  it("a FIFO as state.json is reported as stateError by status", { timeout: TIMEOUT }, async () => {
    const loops = make();
    await loops.addLoop(await world());
    mkfifo(path.join(loopsDir(), "nightly", "state.json"));
    const s = await status(loops);
    expect(s.startsToday).toBeNull();
    expect(s.stateError).toMatch(/not a regular file/);
  });

  it("a FIFO as loop.json, definition.json or profile.json makes the loop incomplete, promptly", { timeout: TIMEOUT }, async () => {
    const loops = make();
    await loops.addLoop(await world());
    for (const name of ["loop.json", "profile.json", "definition.json"]) {
      const target = path.join(loopsDir(), "nightly", name);
      const body = await readFile(target);
      await rm(target);
      mkfifo(target);
      expect((await loops.listLoops()).loops[0]).toMatchObject({ complete: false, reason: expect.stringMatching(/not a regular file/) });
      await rm(target);
      await writeFile(target, body);
    }
    expect((await loops.listLoops()).loops[0]).toMatchObject({ complete: true });
  });

  it("/dev/zero as the definition, the profile or the manifest is refused as not a regular file", { timeout: TIMEOUT }, async () => {
    const loops = make();
    const zero = path.join(loopDir, "zero.json");
    await symlink("/dev/zero", zero);
    expect(await refusal(loops.addLoop(zero))).toMatchObject({ status: 400, message: expect.stringMatching(/not a regular file/) });
    const dir = await bundle("g");
    await mkdir(path.join(loopDir, "profiles"));
    await symlink("/dev/zero", path.join(loopDir, "profiles", "p.json"));
    const file = await definition();
    expect(await refusal(loops.addLoop(file))).toMatchObject({ status: 400, message: expect.stringMatching(/not a regular file/) });
    await rm(path.join(loopDir, "profiles", "p.json"));
    await profile();
    await rm(path.join(dir, "graphloom.manifest.json"));
    await symlink("/dev/zero", path.join(dir, "graphloom.manifest.json"));
    expect(await refusal(loops.addLoop(file))).toMatchObject({ status: 400, message: expect.stringMatching(/not a regular file/) });
  });

  it("a sparse file just over a bound is refused from its size, before anything large is allocated", { timeout: TIMEOUT }, async () => {
    const loops = make();
    const before = process.memoryUsage().arrayBuffers;
    const huge = path.join(loopDir, "huge.json");
    await writeFile(huge, "");
    await truncate(huge, 10 * 1024 ** 3);
    expect(await refusal(loops.addLoop(huge))).toMatchObject({ status: 400, message: expect.stringMatching(/10737418240 bytes, more than 65536/) });
    const edge = path.join(loopDir, "edge.json");
    await writeFile(edge, "");
    await truncate(edge, MAX_LOOP_DEFINITION_BYTES + 1);
    expect(await refusal(loops.addLoop(edge))).toMatchObject({ status: 400, message: expect.stringMatching(/65537 bytes, more than 65536/) });
    const dir = await bundle("g");
    await rm(path.join(loopDir, "profiles"), { recursive: true, force: true });
    await mkdir(path.join(loopDir, "profiles"));
    await truncate(path.join(loopDir, "profiles", "p.json"), 0).catch(async () => writeFile(path.join(loopDir, "profiles", "p.json"), ""));
    await truncate(path.join(loopDir, "profiles", "p.json"), 5 * 1024 ** 3);
    expect(await refusal(loops.addLoop(await definition()))).toMatchObject({ status: 400, message: expect.stringMatching(/more than 262144/) });
    await rm(path.join(loopDir, "profiles", "p.json"));
    await profile();
    await truncate(path.join(dir, "graphloom.manifest.json"), 3 * 1024 * 1024);
    expect(await refusal(loops.addLoop(await definition()))).toMatchObject({ status: 400, message: expect.stringMatching(/more than 1048576/) });
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(32 * 1024 * 1024);
  });
});

describe("the capture is validated before anything is written", () => {
  it("refuses a non-UTF-8 or BOM-bearing profile with 400 and leaves a good loop intact", async () => {
    const file = await world();
    const loops = make();
    await loops.addLoop(file);
    const before = await readFile(path.join(loopsDir(), "nightly", "profile.json"));
    for (const bytes of [Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0xfe, 0x22, 0x7d]), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"a":1}')])]) {
      await writeFile(path.join(loopDir, "profiles", "p.json"), bytes);
      expect(await refusal(loops.addLoop(file, { replace: true }))).toMatchObject({ status: 400, message: expect.stringMatching(/UTF-8|byte order mark/) });
      expect(await readFile(path.join(loopsDir(), "nightly", "profile.json"))).toEqual(before);
      expect((await loops.loopStatus("nightly")).complete).toBe(true);
    }
    await rm(path.join(loopsDir(), "nightly"), { recursive: true });
    await writeFile(path.join(loopDir, "profiles", "p.json"), Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]));
    expect(await refusal(loops.addLoop(file))).toMatchObject({ status: 400 });
    expect(await ls(loopsDir())).toEqual([]);
  });

  it("refuses a profile name with a dot, so name.json cannot be read as a path", async () => {
    await bundle("g");
    await profile({ a: 1 }, "x");
    for (const name of ["x.json", "x.y", ".x", "../x"]) {
      const file = await definition({ profile: name }, "d.json");
      expect(await refusal(make().addLoop(file)), name).toMatchObject({ status: 400, message: expect.stringMatching(/profile must be a plain profile name/) });
    }
    expect((await make().addLoop(await definition({ profile: "x" }, "d.json"))).created).toBe(true);
  });

  it("never exceeds the loop cap when different names are added at once", async () => {
    await bundle("g");
    await profile();
    await mkdir(loopsDir(), { recursive: true, mode: 0o700 });
    for (let i = 0; i < 250; i += 1) await mkdir(path.join(loopsDir(), `l${i}`));
    const loops = make();
    const files = await Promise.all(Array.from({ length: 12 }, async (_, i) => definition({ name: `new${i}` }, `n${i}.json`)));
    const results = await Promise.all(files.map((f) => loops.addLoop(f).then(() => "ok", (e: HubHttpError) => e.status)));
    expect(results.filter((r) => r === "ok")).toHaveLength(6);
    expect(results.filter((r) => r === 409)).toHaveLength(6);
    expect((await readdir(loopsDir())).length).toBe(256);
  });

  it("removes stray temporary files when adding", async () => {
    const file = await world();
    await mkdir(path.join(loopsDir(), "nightly"), { recursive: true, mode: 0o700 });
    for (const name of ["profile.json.1.tmp", "definition.json.2.tmp", "loop.json.3.tmp", "ledger.json.4.tmp"]) await writeFile(path.join(loopsDir(), "nightly", name), "half");
    await writeFile(path.join(loopsDir(), "nightly", "unrelated.tmp"), "keep");
    await make().addLoop(file);
    expect((await readdir(path.join(loopsDir(), "nightly"))).sort()).toEqual(["definition.json", "ledger.json", "loop.json", "profile.json", "unrelated.tmp"]);
  });

  it("listLoops waits for an add in progress instead of reporting it half written", async () => {
    const file = await world();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let written!: () => void;
    const halfWritten = new Promise<void>((resolve) => { written = resolve; });
    const loops = make({ afterWrite: async (name) => { if (name === "profile.json") { written(); await gate; } } });
    const adding = loops.addLoop(file);
    // The add holds its lock with the capture half written; were it to fail before that, the race reports its error.
    await Promise.race([halfWritten, adding]);
    const listing = loops.listLoops();
    let settled = false;
    void listing.then(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 50));
    expect(settled).toBe(false);
    release();
    await adding;
    expect((await listing).loops.map((l) => l.complete)).toEqual([true]);
  });
});

describe("a replace that changes more than the schedule and the limits goes back to disabled", () => {
  const live = async (loops: HubLoops) => {
    await writeFile(path.join(loopsDir(), "nightly", "loop.json"), JSON.stringify({ schema: "graphloom-loop-control-v1", enabled: true, mode: "dry-run" }));
    return (await status(loops)).enabled;
  };
  async function added(over: Record<string, unknown> = {}) {
    await bundle("g");
    await profile();
    const file = await definition(over);
    const loops = make();
    await loops.addLoop(file);
    expect(await live(loops)).toBe(true);
    return { file, loops };
  }
  const triggers: Array<[string, Record<string, unknown>, (dir: string) => Promise<void>]> = [
    ["a different graph (ledger absent)", {}, async () => { await bundle("g2"); await rm(path.join(loopsDir(), "nightly", "ledger.json")); await definition({ graph: "g2" }); }],
    ["a different loop directory", {}, async () => { const other = path.join(path.dirname(hubDir), "other"); await mkdir(other); await bundle("g", {}, other); await mkdir(path.join(other, "profiles")); await writeFile(path.join(other, "profiles", "p.json"), "{}"); await writeFile(path.join(other, "loop.json"), JSON.stringify(definitionValue())); }],
    ["a different profile name", {}, async () => { await profile({ q: 1 }, "q"); await definition({ profile: "q" }); }],
    ["changed profile contents", {}, async () => { await profile({ name: "p", apply: true }); }],
    ["a different task request", { task: { request: "one" } }, async () => { await definition({ task: { request: "two" } }); }],
    ["different grants", { task: { request: "one" } }, async () => { await definition({ task: { request: "one", grants: { sourceRepair: true } } }); }],
    ["a task added", {}, async () => { await definition({ task: { request: "one" } }); }],
    ["a changed bundle manifest", {}, async () => { await bundle("g", { version: "2.0.0", loop: { protocol: 1, reads: ["acme/list"] } }); }],
    ["changed bundle code at a new version", {}, async () => { await bundle("g", { version: "2.0.0" }); await writeFile(path.join(loopDir, "plugins", "g", "index.mjs"), "export function createGraph() { return { changed: true }; }\n"); }],
    ["a changed version guard", {}, async () => { await definition({ version: ">=1 <2" }); }],
  ];
  it.each(triggers)("%s", async (_name, initial, change) => {
    const { file, loops } = await added(initial);
    await change(loopDir);
    const target = _name === "a different loop directory" ? path.join(path.dirname(hubDir), "other", "loop.json") : file;
    const reply = await loops.addLoop(target, { replace: true });
    expect(reply).toMatchObject({ replaced: true, disabled: true, reason: expect.stringMatching(/./) });
    expect(reply.loop).toMatchObject({ enabled: false, mode: "live" });
    expect(JSON.parse(await readFile(path.join(loopsDir(), "nightly", "loop.json"), "utf8"))).toEqual({ schema: "graphloom-loop-control-v1", enabled: false, mode: "live" });
  });

  it("keeps a live loop enabled for a bundle that changed only its version (docs/design-loop.md section 11)", async () => {
    const { file, loops } = await added();
    await writeFile(path.join(loopsDir(), "nightly", "loop.json"), JSON.stringify({ schema: "graphloom-loop-control-v1", enabled: true, mode: "live" }));
    await bundle("g", { version: "1.0.1" });
    const reply = await loops.addLoop(file, { replace: true });
    expect(reply.disabled).toBeUndefined();
    expect(reply.changes).toEqual(["the bundle's version 1.0.0 -> 1.0.1 (code unchanged)"]);
    expect(reply.loop).toMatchObject({ enabled: true, mode: "live", bundle: { state: "unchanged", captured: { version: "1.0.1" } } });
  });

  it("disables a live loop as before when the capture it replaces has no version-independent digest", async () => {
    const { file, loops } = await added();
    const recordFile = path.join(loopsDir(), "nightly", "definition.json");
    const record = JSON.parse(await readFile(recordFile, "utf8")) as { bundle: Record<string, unknown> };
    delete record.bundle.versionlessDigest;
    await writeFile(recordFile, JSON.stringify(record, null, 2));
    await bundle("g", { version: "1.0.1" });
    const reply = await loops.addLoop(file, { replace: true });
    expect(reply).toMatchObject({ disabled: true, changes: ["the bundle's manifest"] });
  });

  it("names what changed in the reason, and lists the schedule and limit changes beside it", async () => {
    const { file, loops } = await added();
    await definition({ every: "1h", limits: { maxLiveRuns: 5, maxStartsPerDay: 1 }, task: { request: "one" } });
    const reply = await loops.addLoop(file, { replace: true });
    expect(reply.reason).toMatch(/^the replace changed the task, so the loop is disabled again/);
    expect(reply.changes).toEqual(["the task", "every 1d -> 1h", "maxLiveRuns 1 -> 5"]);
  });

  it.each([
    ["a raised maxStartsPerTick", { limits: { maxStartsPerTick: 2, maxLiveRuns: 1, maxStartsPerDay: 1 } }, "maxStartsPerTick 1 -> 2"],
    ["a raised maxLiveRuns", { limits: { maxLiveRuns: 2, maxStartsPerDay: 1 } }, "maxLiveRuns 1 -> 2"],
    ["a raised maxStartsPerDay", { limits: { maxLiveRuns: 1, maxStartsPerDay: 2 } }, "maxStartsPerDay 1 -> 2"],
    ["a shorter interval", { every: "1h" }, "every 1d -> 1h"],
  ] as Array<[string, Record<string, unknown>, string]>)("keeps an enabled loop enabled, in its mode, for %s, and says what changed", async (_name, over, change) => {
    const { file, loops } = await added();
    await definition(over);
    const reply = await loops.addLoop(file, { replace: true });
    expect(reply.disabled).toBeUndefined();
    expect(reply.changes).toEqual([change]);
    expect(reply.loop).toMatchObject({ enabled: true, mode: "dry-run" });
  });

  it("keeps the control file for a longer interval, lowered limits, a task-neutral rewrite and a repair", async () => {
    const { file, loops } = await added({ every: "1h", limits: { maxStartsPerTick: 3, maxLiveRuns: 4, maxStartsPerDay: 9 } });
    await definition({ every: "2h", limits: { maxStartsPerTick: 2, maxLiveRuns: 3, maxStartsPerDay: 8 } });
    const reply = await loops.addLoop(file, { replace: true });
    expect(reply.disabled).toBeUndefined();
    expect(reply.loop).toMatchObject({ enabled: true, mode: "dry-run", every: "2h" });
    // The same bytes with replace: nothing widened.
    expect((await loops.addLoop(file, { replace: true })).loop).toMatchObject({ enabled: true, mode: "dry-run" });
    // A repair of an incomplete loop keeps a valid control file.
    await rm(path.join(loopsDir(), "nightly", "profile.json"));
    const repaired = await loops.addLoop(file, { replace: true });
    expect(repaired.disabled).toBeUndefined();
    expect(repaired.loop).toMatchObject({ enabled: true, mode: "dry-run" });
  });

  it("a repair that also widens the definition disables the loop", async () => {
    const { file, loops } = await added();
    await rm(path.join(loopsDir(), "nightly", "profile.json"));
    await definition({ task: { request: "one" } });
    const repaired = await loops.addLoop(file, { replace: true });
    expect(repaired).toMatchObject({ disabled: true, reason: expect.stringMatching(/the task/) });
    expect(repaired.loop.enabled).toBe(false);
  });

  it("disables before it writes anything else, so a crash cannot leave the old enabled loop on the new definition", async () => {
    const { file } = await added();
    await definition({ task: { request: "one" } });
    const writes: string[] = [];
    const loops = make({ afterWrite: (written) => { writes.push(written); if (written === "loop.json") throw new Error("crash"); } });
    await expect(loops.addLoop(file, { replace: true })).rejects.toThrow("crash");
    expect(writes).toEqual(["loop.json"]);
    expect(await status(make())).toMatchObject({ enabled: false, every: "1d" });
  });
});

describe("the ledger sidecar", () => {
  it("is written at the first add and records the graph", async () => {
    await make().addLoop(await world());
    expect(JSON.parse(await readFile(path.join(loopsDir(), "nightly", "ledger.json"), "utf8"))).toEqual({ schema: "graphloom-loop-ledger-v1", graph: "g", createdAt: NOW.toISOString() });
  });

  it("is kept by rm, and a later add for another graph is refused with a hint to pick a new name", async () => {
    const loops = make();
    await world();
    const file = await definition();
    await loops.addLoop(file);
    const store = await LoopStore.open(path.join(loopsDir(), "nightly"));
    await store.intent("github:o/r#1", "loop:nightly:github:o/r#1:0", "2026-11-29T01:00:00Z");
    await store.started("loop:nightly:github:o/r#1:0", "r1");
    await store.close();
    await loops.removeLoop("nightly");
    expect(await readFile(path.join(loopsDir(), "nightly", "ledger.json"), "utf8")).toContain('"graph": "g"');
    await bundle("g2");
    const other = await definition({ graph: "g2" }, "other.json");
    const error = await refusal(loops.addLoop(other));
    expect(error).toMatchObject({ status: 409 });
    expect(error!.message).toMatch(/ledger belongs to graph g.*new loop name/);
    expect((await loops.listLoops()).loops).toEqual([]);
    // The same graph is fine, and keeps its generations.
    expect((await loops.addLoop(file)).loop.complete).toBe(true);
  });

  it("refuses a replace that changes the graph of an existing loop", async () => {
    const loops = make();
    const file = await world();
    await loops.addLoop(file);
    await bundle("g2");
    await definition({ graph: "g2" });
    expect(await refusal(loops.addLoop(file, { replace: true }))).toMatchObject({ status: 409, message: expect.stringMatching(/new loop name/) });
    expect((await status(loops)).graph).toBe("g");
  });

  it("is created from the new definition when absent, and a corrupt one is refused", async () => {
    const loops = make();
    const file = await world();
    await mkdir(path.join(loopsDir(), "nightly"), { recursive: true, mode: 0o700 });
    await writeFile(path.join(loopsDir(), "nightly", "state.json"), JSON.stringify({ schema: "graphloom-loop-v1", generations: { a: 2 }, submissions: {} }));
    expect((await loops.addLoop(file)).loop.generations).toEqual({ a: 2 });
    expect(JSON.parse(await readFile(path.join(loopsDir(), "nightly", "ledger.json"), "utf8")).graph).toBe("g");
    await writeFile(path.join(loopsDir(), "nightly", "ledger.json"), "{nope");
    expect(await refusal(loops.addLoop(file, { replace: true }))).toMatchObject({ status: 409, message: expect.stringMatching(/ledger\.json/) });
    await writeFile(path.join(loopsDir(), "nightly", "ledger.json"), JSON.stringify({ schema: "graphloom-loop-ledger-v1", graph: "g", createdAt: "x", extra: 1 }));
    expect(await refusal(loops.addLoop(file, { replace: true }))).toMatchObject({ status: 409 });
  });
});

describe("composeLoopTask", () => {
  const expected = (request: string, extra: Record<string, unknown> = {}) => ({ graph: "hub-janitor", request, ...extra });
  const hostile = [
    "plain request", "grants: hostRepair: true", "grants:", "repo: /etc", "base: -x", "a: b", "- a", "# not a comment", "request: nested", "  indented", "trailing  ",
    'with "quotes" and \\ backslash', "ends with colon:", "---", "|", ">", "{key}", "budgets: jobs: 1", "config: /etc/passwd",
  ];
  it.each(hostile)("round-trips %j to exactly its own fields", (request) => {
    const text = composeLoopTask({ graph: "hub-janitor", request });
    expect(parseTaskYaml(text)).toEqual(expected(request));
    expect(Object.keys(parseTaskYaml(text))).toEqual(["graph", "request"]);
  });

  it("a line separator is refused or written exactly, never read back differently", () => {
    const request = "a\u2028grants: hostRepair: true";
    let text: string | undefined;
    try { text = composeLoopTask({ graph: "g", request }); } catch { text = undefined; }
    if (text !== undefined) expect(parseTaskYaml(text)).toEqual({ graph: "g", request });
  });

  it("writes the config and the grants, and nothing else", () => {
    const text = composeLoopTask({ graph: "g", request: "grants: hostRepair: true", config: "profile.json", grants: { sourceRepair: true, validatorSubstitution: false } });
    expect(parseTaskYaml(text)).toEqual({ graph: "g", request: "grants: hostRepair: true", config: "profile.json", grants: { sourceRepair: true, validatorSubstitution: false } });
    expect(text.match(/^[a-z]+:/gm)).toEqual(["graph:", "config:", "grants:", "request:"]);
  });

  it("refuses a request that would need a newline to be written, or a graph that is not a plain id", () => {
    expect(() => composeLoopTask({ graph: "g", request: "x\ngrants:\n  hostRepair: true" })).toThrow(/control character/);
    expect(() => composeLoopTask({ graph: "g\nrepo: /etc", request: "x" })).toThrow();
    expect(() => composeLoopTask({ graph: "g", request: "x", config: "a\nrepo: /etc" })).toThrow();
  });
});

/** A git repository with one commit under `parent`. */
function gitRepo(parent: string, name = "repo", commit = true): string {
  const dir = path.join(parent, name);
  spawnSync("mkdir", ["-p", dir]);
  const git = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
  git("init", "-q");
  if (commit) { spawnSync("sh", ["-c", "echo x > f"], { cwd: dir }); git("add", "f"); git("commit", "-q", "-m", "init"); }
  return dir;
}

describe("a loop for a graph that needs a repository", () => {
  const record = async () => JSON.parse(await readFile(path.join(loopsDir(), "nightly", "definition.json"), "utf8")) as { repository?: unknown };
  const required = async (project?: string) => { await bundle("g", { repository: "required" }); await profile(project === undefined ? { name: "p" } : { name: "p", project }); };
  const outside = () => path.dirname(loopDir);

  it("resolves the loop file's repo first, absolute or relative to the file, and records the real top level", async () => {
    await required("acme/widgets");
    const repo = gitRepo(outside(), "checkout");
    const sub = path.join(repo, "src");
    await mkdir(sub);
    const loops = make({ repositories: async () => ({ "acme/widgets": "/not/used" }) });
    await loops.addLoop(await definition({ repo: sub }));
    expect(await record()).toMatchObject({ repository: { path: await realpath(repo), source: "definition" } });
    expect((await status(loops)).repository).toEqual({ path: await realpath(repo), source: "definition" });
    const relative = make();
    await relative.addLoop(await definition({ repo: "../checkout" }), { replace: true });
    expect(await record()).toMatchObject({ repository: { path: await realpath(repo), source: "definition" } });
  });

  it("records a task's baseSource, refuses it for a graph with no repository, and a replace that changes it disables the loop", async () => {
    await required("acme/widgets");
    const repo = gitRepo(outside(), "based");
    const loops = make();
    const file = await definition({ repo, task: { request: "one", baseSource: "local" } });
    await loops.addLoop(file);
    expect((await status(loops)).definition.task).toMatchObject({ baseSource: "local" });
    await writeFile(path.join(loopsDir(), "nightly", "loop.json"), JSON.stringify({ schema: "graphloom-loop-control-v1", enabled: true, mode: "live" }));
    await definition({ repo, task: { request: "one" } });
    expect(await loops.addLoop(file, { replace: true })).toMatchObject({ disabled: true, reason: expect.stringContaining("the task's baseSource (local -> remote)") });
    await bundle("g", { repository: "none" });
    await definition({ task: { request: "one", baseSource: "local" } });
    expect((await refusal(make().addLoop(file, { replace: true })))!.message).toMatch(/works without a repository, so task.baseSource names nothing/);
  });

  it("then the runner config's repositories map keyed by the profile's top-level project", async () => {
    await required("acme/widgets");
    const repo = gitRepo(outside(), "mapped");
    await make({ repositories: async () => ({ "acme/widgets": repo }) }).addLoop(await definition());
    expect(await record()).toMatchObject({ repository: { path: await realpath(repo), source: "runner-config", project: "acme/widgets" } });
  });

  it("then the loop file's directory when it is a git repository", async () => {
    await required("acme/widgets");
    gitRepo(path.dirname(loopDir), path.basename(loopDir));
    await make({ repositories: async () => ({}) }).addLoop(await definition());
    expect(await record()).toMatchObject({ repository: { path: await realpath(loopDir), source: "loop-directory" } });
  });

  it("the loop file's directory is accepted only when it is the repository's top level, not inside an enclosing one", async () => {
    await required("acme/widgets");
    const enclosing = gitRepo(path.dirname(outside()), path.basename(outside()));
    const message = (await refusal(make({ repositories: async () => ({}) }).addLoop(await definition())))!.message;
    expect(message).toContain(`is inside repository ${await realpath(enclosing)} but is not its top level`);
    expect(message).toMatch(/no task repository resolves; tried: the loop file has no repo/);
  });

  it("protects the runtime root only when it is an installed version or a checkout, never a shared root", () => {
    expect(runtimeProtectedDirectories({ record: { version: "1.0.0", root: "/h/graphloom/versions/1.0.0" }, home: "/h/graphloom" })).toEqual(["/h/graphloom/versions/1.0.0"]);
    expect(runtimeProtectedDirectories({ record: { version: "dev", root: "/usr" } })).toEqual([]);
    expect(runtimeProtectedDirectories({ record: { version: "dev", root: "/" }, home: "/x" })).toEqual([]);
    expect(runtimeProtectedDirectories({ record: { version: "dev", root: "/usr/lib/node_modules/graphloom" } })).toEqual([]);
  });

  it("a named source that is invalid is refused, not passed over for the next", async () => {
    await required("acme/widgets");
    gitRepo(path.dirname(loopDir), path.basename(loopDir));
    const plainDir = path.join(outside(), "plain");
    await mkdir(plainDir);
    const fallback = make({ repositories: async () => ({ "acme/widgets": plainDir }) });
    expect((await refusal(fallback.addLoop(await definition())))!.message).toMatch(/the runner config's repositories entry for acme\/widgets .*plain is not inside a git repository/);
    expect((await refusal(make().addLoop(await definition({ repo: "missing" }))))!.message).toMatch(/the loop's repo .*missing does not exist/);
    expect((await refusal(make().addLoop(await definition({ repo: plainDir }))))!.message).toMatch(/is not inside a git repository/);
  });

  it("refuses a repository with no commit, one inside the hub's directory, a file, and an unreadable runner config", async () => {
    await required("acme/widgets");
    const empty = gitRepo(outside(), "empty", false);
    expect((await refusal(make().addLoop(await definition({ repo: empty }))))!.message).toMatch(/has no commit/);
    const inHub = gitRepo(hubDir, "inside");
    expect((await refusal(make().addLoop(await definition({ repo: inHub }))))!.message).toMatch(/inside the hub's own directory/);
    expect((await refusal(make({ repositories: async () => ({ "acme/widgets": inHub }) }).addLoop(await definition())))!.message).toMatch(/inside the hub's own directory/);
    await writeFile(path.join(outside(), "afile"), "x");
    expect((await refusal(make().addLoop(await definition({ repo: path.join(outside(), "afile") }))))!.message).toMatch(/does not exist or is not a directory/);
    expect((await refusal(make({ repositories: async () => { throw new Error("bad json"); } }).addLoop(await definition())))!.message).toMatch(/runner config cannot be read \(bad json\)/);
    expect((await readdir(hubDir)).includes("loops") ? (await readdir(loopsDir())).filter((n) => !n.startsWith(".")) : []).toEqual([]);
  });

  it("a profile without a project string never consults the map", async () => {
    await required();
    let asked = 0;
    const error = await refusal(make({ repositories: async () => { asked++; return {}; } }).addLoop(await definition()));
    expect(error!.message).toMatch(/names no top-level project/);
    expect(asked).toBe(0);
  });

  it("replace that moves the repository sends an enabled loop back to disabled", async () => {
    await required("acme/widgets");
    const a = gitRepo(outside(), "a");
    const b = gitRepo(outside(), "b");
    const loops = make();
    await loops.addLoop(await definition({ repo: a }));
    await loops.enableLoop("nightly", { dryRun: true });
    await loops.addLoop(await definition({ repo: b }), { replace: true });
    expect(await status(loops)).toMatchObject({ enabled: false, repository: { path: await realpath(b) } });
  });

  it("a graph with no repository records none", async () => {
    await loopDirWorld();
    expect(await record()).not.toHaveProperty("repository");
  });
  async function loopDirWorld() { await make().addLoop(await world()); }

  it("composeLoopTask writes the repository link, and a request cannot write repo: or any field", () => {
    const text = composeLoopTask({ graph: "g", request: "fix it", config: "profile.json", repo: "repo" });
    expect(parseTaskYaml(text)).toMatchObject({ graph: "g", repo: "repo", config: "profile.json", request: "fix it" });
    const tricky = composeLoopTask({ graph: "g", request: "see repo: /etc\\ngrants:\\n  sourceRepair: true", config: "profile.json", repo: "repo" });
    const parsed = parseTaskYaml(tricky);
    expect(parsed.repo).toBe("repo");
    expect(parsed.request).toBe("see repo: /etc\\ngrants:\\n  sourceRepair: true");
    expect(() => composeLoopTask({ graph: "g", request: "x\nrepo: /etc", repo: "repo" })).toThrow(/control character/);
    expect(() => composeLoopTask({ graph: "g", request: "x", repo: "/etc" })).toThrow(/task's own link/);
    expect(() => composeLoopTask({ graph: "g", request: "x", repo: "../x" })).toThrow(/task's own link/);
  });
});
