// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { LoopStore } from "@graphloom/loop";
import { hubRequest } from "../src/hub-client.js";
import type { LoopAddReply, LoopRemoveReply, LoopStatusReply, LoopSummary } from "../src/hub-loops.js";
import { serveHub } from "../src/hub-server.js";
import { loopCommand } from "../src/loop-cli.js";
import { fakeInput, passingDoctor, socketEnvironment, SocketTestDriver } from "./hub-test-env.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
const janitor = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "examples", "plugins", "hub-janitor");

/** A loop directory with the hub-janitor bundle linked as plugins/hub-janitor (its default profile is the bundle's own) and a definition file. */
async function janitorLoop(over: Record<string, unknown> = {}): Promise<{ dir: string; file: string }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gl-loop-dir-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, "plugins"));
  await symlink(janitor, path.join(dir, "plugins", "hub-janitor"));
  const file = path.join(dir, "hub-housekeeping.json");
  await writeFile(file, JSON.stringify({ name: "hub-housekeeping", every: "1d", graph: "hub-janitor", profile: "default", sink: "hub", limits: { maxLiveRuns: 1, maxStartsPerDay: 1 }, task: { request: "Housekeeping for {key}." }, ...over }));
  return { dir, file };
}

async function cli(argv: string[], socket: string): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [], err: string[] = [];
  const code = await loopCommand([...argv, "--socket", socket], (l) => out.push(l), (l) => err.push(l));
  return { code, out, err };
}

describe("loop routes on a real hub", () => {
  it("adds, lists, reports and removes a loop over the socket", async () => {
    const { socket, directory } = await socketEnvironment(cleanups);
    const { file } = await janitorLoop();
    expect(await hubRequest<{ loops: LoopSummary[] }>("GET", "/v1/loops", undefined, socket)).toEqual({ loops: [] });
    const added = await hubRequest<LoopAddReply>("POST", "/v1/loops", { definitionPath: file }, socket);
    expect(added).toMatchObject({ created: true, replaced: false, unchanged: false, loop: { name: "hub-housekeeping", graph: "hub-janitor", profile: "default", enabled: false, mode: "live" } });
    expect(added.loop.definition.task).toEqual({ request: "Housekeeping for {key}." });
    expect(added.loop.bundle.state).toBe("unchanged");
    expect(added.loop.bundle.captured.version).toBe(JSON.parse(await readFile(path.join(janitor, "graphloom.manifest.json"), "utf8")).version);
    expect(await readFile(path.join(directory, "loops", "hub-housekeeping", "profile.json"), "utf8")).toBe(await readFile(path.join(janitor, "profiles", "default.json"), "utf8"));
    expect((await stat(path.join(directory, "loops", "hub-housekeeping"))).mode & 0o777).toBe(0o700);

    const listed = await hubRequest<{ loops: LoopSummary[] }>("GET", "/v1/loops", undefined, socket);
    expect(listed.loops).toEqual([expect.objectContaining({ name: "hub-housekeeping", complete: true, enabled: false })]);
    const one = await hubRequest<LoopStatusReply>("GET", "/v1/loops/hub-housekeeping", undefined, socket);
    expect(one).toMatchObject({ complete: true, startsToday: 0, generations: {}, liveRuns: 0, latest: {} });

    const removed = await hubRequest<LoopRemoveReply>("POST", "/v1/loops/hub-housekeeping/remove", {}, socket);
    expect(removed).toEqual({ name: "hub-housekeeping", removed: true, stateKept: false });
    expect(await hubRequest("GET", "/v1/loops", undefined, socket)).toEqual({ loops: [] });
  });

  it("answers 201 for a new loop, 200 for the same bytes, and 409 for different ones unless replaced", async () => {
    const { socket } = await socketEnvironment(cleanups);
    const { file } = await janitorLoop();
    const post = async (body: unknown) => {
      const { request } = await import("node:http");
      return new Promise<{ status: number; body: any }>((resolve, reject) => {
        const payload = JSON.stringify(body);
        const req = request({ socketPath: socket, path: "/v1/loops", method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString()) }));
        });
        req.on("error", reject);
        req.end(payload);
      });
    };
    expect((await post({ definitionPath: file })).status).toBe(201);
    const again = await post({ definitionPath: file });
    expect(again.status).toBe(200);
    expect(again.body.unchanged).toBe(true);
    await writeFile(file, JSON.stringify({ name: "hub-housekeeping", every: "2d", graph: "hub-janitor", profile: "default", sink: "hub", limits: { maxLiveRuns: 1, maxStartsPerDay: 1 } }));
    const conflict = await post({ definitionPath: file });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error).toMatch(/--replace/);
    const replaced = await post({ definitionPath: file, replace: true });
    expect(replaced.status).toBe(200);
    expect(replaced.body).toMatchObject({ replaced: true, loop: { every: "2d" } });
  });

  it("validates bodies and names like the neighbouring routes", async () => {
    const { socket } = await socketEnvironment(cleanups);
    const { file } = await janitorLoop();
    const status = async (method: string, route: string, body?: unknown) => hubRequest(method, route, body, socket).then(() => 200, (e: { status: number }) => e.status);
    expect(await status("POST", "/v1/loops", { definitionPath: "relative.json" })).toBe(400);
    expect(await status("POST", "/v1/loops", {})).toBe(400);
    expect(await status("POST", "/v1/loops", { definitionPath: 5 })).toBe(400);
    expect(await status("POST", "/v1/loops", { definitionPath: file, replace: "yes" })).toBe(400);
    expect(await status("POST", "/v1/loops", { definitionPath: file, extra: 1 })).toBe(400);
    expect(await status("POST", "/v1/loops", { definitionPath: `/${"a".repeat(5000)}` })).toBe(400);
    expect(await status("POST", "/v1/loops", { definitionPath: path.join(path.dirname(file), "absent.json") })).toBe(404);
    expect(await status("POST", "/v1/loops", { definitionPath: "/x", pad: "y".repeat(70_000) })).toBe(413);
    expect(await status("GET", "/v1/loops/nope")).toBe(404);
    expect(await status("GET", "/v1/loops/bad%2Fname")).toBe(400);
    expect(await status("POST", "/v1/loops/nope/remove", {})).toBe(404);
    expect(await status("POST", "/v1/loops/nope/remove", { x: 1 })).toBe(400);
    expect(await status("PUT", "/v1/loops", {})).toBe(404);
    expect(await status("DELETE", "/v1/loops/nope")).toBe(404);
    expect(await status("POST", "/v1/loops/nope", {})).toBe(404);
    expect(await status("GET", "/v1/loops/nope/remove")).toBe(404);
  });

  it("refuses a repository graph that resolves no repository and a non-loopable bundle with 400, and writes nothing", async () => {
    const { socket, directory } = await socketEnvironment(cleanups);
    const { dir } = await janitorLoop();
    const mk = async (graph: string, manifest: Record<string, unknown>) => {
      const bundle = path.join(dir, "plugins", graph);
      await mkdir(bundle);
      await writeFile(path.join(bundle, "index.mjs"), "export function createGraph() { return {}; }\n");
      await writeFile(path.join(bundle, "graphloom.manifest.json"), JSON.stringify({ graphId: graph, version: "1", sdkProtocol: 1, entryPoints: { createGraph: "./index.mjs" }, ...manifest }));
      await mkdir(path.join(dir, "profiles"), { recursive: true });
      await writeFile(path.join(dir, "profiles", "p.json"), "{}");
      const file = path.join(dir, `${graph}.json`);
      await writeFile(file, JSON.stringify({ name: graph, every: "1d", graph, profile: "p", sink: "hub", limits: { maxLiveRuns: 1, maxStartsPerDay: 1 } }));
      return file;
    };
    const repo = await mk("needs-repo", { repository: "required", loop: { protocol: 1, reads: [] } });
    await expect(hubRequest("POST", "/v1/loops", { definitionPath: repo }, socket)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/^graph needs-repo needs a repository: no task repository resolves; tried: the loop file has no repo;/) });
    const plain = await mk("no-loop", { repository: "none" });
    await expect(hubRequest("POST", "/v1/loops", { definitionPath: plain }, socket)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/no loop key/) });
    expect(await readdir(path.join(directory, "loops")).catch(() => [])).toEqual([]);
  });

  it("keeps the loop, still disabled, across a hub restart; state.json survives remove and re-add", async () => {
    const env = await socketEnvironment(cleanups);
    const { file } = await janitorLoop();
    await hubRequest("POST", "/v1/loops", { definitionPath: file }, env.socket);
    const before = await hubRequest<LoopStatusReply>("GET", "/v1/loops/hub-housekeeping", undefined, env.socket);
    await env.service.close();
    await expect(hubRequest("GET", "/v1/loops", undefined, env.socket)).rejects.toThrow(/cannot reach hub/);
    const restarted = await serveHub({ config: env.config, driver: new SocketTestDriver(), doctor: passingDoctor, environment: { HOME: env.directory, PATH: process.env.PATH }, captureInput: async (f) => fakeInput(f) });
    cleanups.push(() => restarted.close());
    const after = await hubRequest<LoopStatusReply>("GET", "/v1/loops/hub-housekeeping", undefined, env.socket);
    expect(after).toEqual(before);
    expect(after).toMatchObject({ complete: true, enabled: false, mode: "live" });
    expect((await hubRequest<{ loops: LoopSummary[] }>("GET", "/v1/loops", undefined, env.socket)).loops).toHaveLength(1);

    // A tick would write the loop's state; the hub's status reads it and remove keeps it.
    const dir = path.join(env.directory, "loops", "hub-housekeeping");
    const store = await LoopStore.open(dir);
    await store.intent("day:2026-11-29", "loop:hub-housekeeping:day:2026-11-29:0", new Date().toISOString());
    await store.started("loop:hub-housekeeping:day:2026-11-29:0", "run-x");
    await store.unpark("day:2026-11-29");
    await store.close();
    const withState = await hubRequest<LoopStatusReply>("GET", "/v1/loops/hub-housekeeping", undefined, env.socket);
    expect(withState).toMatchObject({ startsToday: 1, generations: { "day:2026-11-29": 1 } });
    expect(await hubRequest("POST", "/v1/loops/hub-housekeeping/remove", {}, env.socket)).toEqual({ name: "hub-housekeeping", removed: true, stateKept: true });
    expect(await readFile(path.join(dir, "state.json"), "utf8")).toContain("day:2026-11-29");
    const readded = await hubRequest<LoopAddReply>("POST", "/v1/loops", { definitionPath: file }, env.socket);
    expect(readded.created).toBe(true);
    expect(readded.loop.generations).toEqual({ "day:2026-11-29": 1 });
  });

  it("reports a half-captured loop as incomplete over the wire", async () => {
    const { socket, directory } = await socketEnvironment(cleanups);
    const { file } = await janitorLoop();
    await hubRequest("POST", "/v1/loops", { definitionPath: file }, socket);
    await rm(path.join(directory, "loops", "hub-housekeeping", "profile.json"));
    const listed = await hubRequest<{ loops: LoopSummary[] }>("GET", "/v1/loops", undefined, socket);
    expect(listed.loops).toEqual([{ name: "hub-housekeeping", complete: false, reason: expect.stringMatching(/profile\.json missing/) }]);
    await expect(hubRequest("POST", "/v1/loops", { definitionPath: file }, socket)).rejects.toMatchObject({ status: 409 });
    expect(await hubRequest<LoopAddReply>("POST", "/v1/loops", { definitionPath: file, replace: true }, socket)).toMatchObject({ replaced: true, loop: { complete: true } });
  });

  it("does not disturb the submission routes, and the health reply keeps its shape", async () => {
    const { socket } = await socketEnvironment(cleanups);
    const { file } = await janitorLoop();
    await hubRequest("POST", "/v1/loops", { definitionPath: file }, socket);
    expect(await hubRequest("GET", "/v1/submissions", undefined, socket)).toMatchObject({ submissions: [] });
    expect(await hubRequest("GET", "/v1/health", undefined, socket)).toMatchObject({ closing: false });
  });
});

describe("graphloom loop add|list|status|rm", () => {
  it("drives the hub and prints plain text, with exit codes", async () => {
    const { socket } = await socketEnvironment(cleanups);
    const { file } = await janitorLoop();
    let r = await cli(["list"], socket);
    expect(r).toMatchObject({ code: 0, out: ["no loops"] });
    r = await cli(["add", file], socket);
    expect(r.code).toBe(0);
    expect(r.out).toEqual([expect.stringMatching(/^added loop hub-housekeeping \(disabled, hub-janitor\/default every 1d, definition [0-9a-f]{12}\)\na new loop starts disabled; check it with graphloom loop tick hub-housekeeping --dry-run, then graphloom loop enable hub-housekeeping$/)]);
    r = await cli(["add", file], socket);
    expect(r.out[0]).toMatch(/^unchanged loop hub-housekeeping/);
    r = await cli(["list"], socket);
    expect(r.out).toEqual([expect.stringMatching(/^hub-housekeeping  hub-janitor\/default  every 1d  disabled  [0-9a-f]{12}$/)]);
    r = await cli(["status", "hub-housekeeping"], socket);
    expect(r.code).toBe(0);
    expect(r.out.join("\n")).toMatch(/loop hub-housekeeping: disabled \(live\)\n.*graph hub-janitor, profile default.*\n.*definition [0-9a-f]{12} from .*\n.*plugin link .*plugins\/hub-janitor\nbundle: unchanged .*\nstarts today: 0, live runs: 0\nschedule: not scheduled \(disabled\), never ticked\ngenerations: none/);
    await writeFile(file, JSON.stringify({ name: "hub-housekeeping", every: "3h", graph: "hub-janitor", profile: "default", sink: "hub", limits: { maxLiveRuns: 1, maxStartsPerDay: 1 } }));
    r = await cli(["add", file], socket);
    expect(r.code).toBe(1);
    expect(r.err.join("\n")).toMatch(/graphloom loop add: .*--replace/);
    r = await cli(["add", file, "--replace"], socket);
    expect(r).toMatchObject({ code: 0 });
    expect(r.out[0]).toMatch(/^replaced loop hub-housekeeping \(disabled, hub-janitor\/default every 3h/);
    r = await cli(["rm", "hub-housekeeping"], socket);
    expect(r).toMatchObject({ code: 0, out: ["removed loop hub-housekeeping"] });
    r = await cli(["status", "hub-housekeeping"], socket);
    expect(r.code).toBe(1);
    expect(r.err.join("\n")).toMatch(/graphloom loop status: unknown loop hub-housekeeping/);
    expect(r.out).toEqual([]);
  });

  it("says so when a replace sends a loop back to disabled", async () => {
    const { socket, directory } = await socketEnvironment(cleanups);
    const { file } = await janitorLoop();
    await cli(["add", file], socket);
    await writeFile(path.join(directory, "loops", "hub-housekeeping", "loop.json"), JSON.stringify({ schema: "graphloom-loop-control-v1", enabled: true, mode: "dry-run" }));
    await writeFile(file, JSON.stringify({ name: "hub-housekeeping", every: "1h", graph: "hub-janitor", profile: "default", sink: "hub", limits: { maxLiveRuns: 1, maxStartsPerDay: 1 } }));
    const text = await cli(["add", file, "--replace"], socket);
    expect(text.out.join("\n")).toMatch(/^replaced loop hub-housekeeping \(disabled,.*\nchanged: the task, every \S+ -> 1h\nDISABLED: the replace changed the task, so the loop is disabled again/);
    await writeFile(path.join(directory, "loops", "hub-housekeeping", "loop.json"), JSON.stringify({ schema: "graphloom-loop-control-v1", enabled: true, mode: "dry-run" }));
    // Only the schedule changed: the loop stays enabled in its mode, and the output says so.
    await writeFile(file, JSON.stringify({ name: "hub-housekeeping", every: "30m", graph: "hub-janitor", profile: "default", sink: "hub", limits: { maxLiveRuns: 1, maxStartsPerDay: 1 } }));
    const kept = await cli(["add", file, "--replace"], socket);
    expect(kept.out.join("\n")).toBe(kept.out.join("\n").split("\n")[0] + "\nchanged: every 1h -> 30m\nthe loop stays enabled (dry-run): the replace changed only its schedule or limits");
    expect(kept.out[0]).toMatch(/^replaced loop hub-housekeeping \(enabled, dry-run,/);
    await writeFile(file, JSON.stringify({ name: "hub-housekeeping", every: "30m", graph: "hub-janitor", profile: "default", sink: "hub", limits: { maxLiveRuns: 2, maxStartsPerDay: 1 } }));
    expect(JSON.parse((await cli(["add", file, "--replace", "--json"], socket)).out[0]!)).toMatchObject({ changes: ["maxLiveRuns 1 -> 2"], loop: { enabled: true, mode: "dry-run" } });
  });

  it("--json prints the route's JSON; an error prints { error } with exit 1", async () => {
    const { socket } = await socketEnvironment(cleanups);
    const { file } = await janitorLoop();
    const added = await cli(["add", file, "--json"], socket);
    expect(JSON.parse(added.out[0]!)).toMatchObject({ created: true, loop: { name: "hub-housekeeping", enabled: false } });
    expect(JSON.parse((await cli(["list", "--json"], socket)).out[0]!).loops).toHaveLength(1);
    expect(JSON.parse((await cli(["status", "hub-housekeeping", "--json"], socket)).out[0]!)).toMatchObject({ complete: true, liveRuns: 0 });
    const missing = await cli(["status", "nope", "--json"], socket);
    expect(missing.code).toBe(1);
    expect(JSON.parse(missing.out[0]!)).toEqual({ error: "unknown loop nope" });
    expect(JSON.parse((await cli(["rm", "hub-housekeeping", "--json"], socket)).out[0]!)).toEqual({ name: "hub-housekeeping", removed: true, stateKept: false });
  });

  it("makes a relative definition path absolute for the hub", async () => {
    const { socket } = await socketEnvironment(cleanups);
    const { dir } = await janitorLoop();
    const before = process.cwd();
    process.chdir(dir);
    try { expect((await cli(["add", "hub-housekeeping.json"], socket)).code).toBe(0); } finally { process.chdir(before); }
  });

  it("shows an incomplete loop with its repair, and usage errors exit 1", async () => {
    const { socket, directory } = await socketEnvironment(cleanups);
    const { file } = await janitorLoop();
    await cli(["add", file], socket);
    await rm(path.join(directory, "loops", "hub-housekeeping", "loop.json"));
    expect((await cli(["list"], socket)).out[0]).toMatch(/^hub-housekeeping  incomplete: loop\.json missing.*--replace repairs it/);
    expect((await cli(["status", "hub-housekeeping"], socket)).out.join("\n")).toMatch(/incomplete.*\nrepair it with graphloom loop add <file> --replace/);
    for (const argv of [["add"], ["add", "a", "b"], ["list", "x"], ["status"], ["rm"], ["rm", "a", "b"], ["list", "--replace"], ["add", file, "--bogus"], ["status", "x", "--socket"]]) {
      const r = await loopCommand(argv.includes("--socket") ? argv : [...argv, "--socket", socket], () => undefined, () => undefined);
      expect(r, argv.join(" ")).toBe(1);
    }
    const usage: string[] = [];
    await loopCommand(["add", "--socket", socket], () => undefined, (l) => usage.push(l));
    expect(usage.join("\n")).toMatch(/graphloom loop add: needs one definition file\nusage: graphloom loop add <file> \[--replace\]/);
  });

  it("fails with exit 1 and a message when the hub is not reachable", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gl-loop-nohub-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const r = await cli(["list"], path.join(dir, "none.sock"));
    expect(r.code).toBe(1);
    expect(r.err.join("\n")).toMatch(/graphloom loop list: cannot reach hub at/);
  });

  it("--help lists the four commands and does not need a hub", async () => {
    const out: string[] = [];
    expect(await loopCommand(["add", "--help"], (l) => out.push(l), () => undefined)).toBe(0);
    expect(await loopCommand(["--help"], (l) => out.push(l), () => undefined)).toBe(0);
    const text = out.join("\n");
    for (const line of ["graphloom loop add <file> [--replace] [--socket <path>] [--json]", "graphloom loop list [--socket <path>] [--json]", "graphloom loop status <name> [--socket <path>] [--json]", "graphloom loop rm <name> [--socket <path>] [--json]", "graphloom loop evaluate <graph>"]) expect(text).toContain(line);
  });
});
