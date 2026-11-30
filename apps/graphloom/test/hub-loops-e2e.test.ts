// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { confinementUnsupported } from "@graphloom/runner";
import { hubRequest } from "../src/hub-client.js";
import type { LoopStatus, TickReport } from "../src/hub-loops.js";
import { loopCommand } from "../src/loop-cli.js";
import { fakeInput, plainContained, socketEnvironment } from "./hub-test-env.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
const janitor = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "examples", "plugins", "hub-janitor");
const unsupported = await confinementUnsupported();
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** A hub (a real one over its socket; the fake driver, so submissions only queue) with a janitor loop whose task request is a short text. */
async function hubWithLoop(setup?: (directory: string) => Promise<void>) {
  const work = await mkdtemp(path.join(os.tmpdir(), "gl-loop-e2e-"));
  cleanups.push(() => rm(work, { recursive: true, force: true }));
  await mkdir(path.join(work, "plugins"));
  await symlink(janitor, path.join(work, "plugins", "hub-janitor"));
  const file = path.join(work, "hub-housekeeping.json");
  await writeFile(file, JSON.stringify({ name: "hub-housekeeping", every: "1d", graph: "hub-janitor", profile: "default", sink: "hub", limits: { maxLiveRuns: 2, maxStartsPerDay: 2 }, task: { request: "Housekeeping for {key}." } }));
  const env = await socketEnvironment(cleanups, 0, setup, (taskFile) => { const task = readFileSync(taskFile, "utf8"); return { ...fakeInput(taskFile), task, taskDigest: sha(task) }; });
  await hubRequest("POST", "/v1/loops", { definitionPath: file }, env.socket);
  const run = async (argv: string[]) => {
    const out: string[] = [], err: string[] = [];
    const code = await loopCommand([...argv, "--socket", env.socket], (l) => out.push(l), (l) => err.push(l), { pollMs: 100, timeoutMs: 120_000 });
    return { code, out, err, text: out.join("\n") };
  };
  return { env, run, loopDir: path.join(env.directory, "loops", "hub-housekeeping") };
}

describe.skipIf(unsupported !== undefined)("a live tick on a real temp hub with the real evaluator (the contained child's stand-in runs the real __loop-evaluate)", () => {
  it("starts one real submission under the day key, and a second tick the same day starts nothing", async () => {
    const h = await hubWithLoop();
    h.env.driver.contained = plainContained;
    expect((await h.run(["enable", "hub-housekeeping"])).text).toBe("loop hub-housekeeping is enabled (live)");
    const first = await h.run(["tick", "hub-housekeeping", "--json"]);
    expect(first.code, first.err.join("\n")).toBe(0);
    const report = JSON.parse(first.out[0]!) as TickReport & { status: string };
    const day = report.now.slice(0, 10);
    const key = `loop:hub-housekeeping:day:${day}:0`;
    expect(report).toMatchObject({ status: "done", dryRun: false, result: { kind: "decided" }, decisions: [{ subject: `day:${day}`, action: "start", key }] });
    expect(report.submissions).toHaveLength(1);

    // The submission is in the hub, under the loop's key, with the composed task.
    const found = h.env.service.hub.lookupKey(key, false)!;
    expect(found).toMatchObject({ archived: false, state: "queued", id: report.submissions![0]!.submissionId, runId: report.submissions![0]!.runId });
    const stored = h.env.service.hub.inspect(found.id);
    expect(stored.key).toBe(key);
    expect(await readFile(stored.input.taskFile, "utf8")).toMatch(/^graph: hub-janitor\nconfig: profile\.json\nrequest: "Housekeeping for day:\d{4}-\d\d-\d\d\."\n$/);
    const listed = await hubRequest<{ submissions: Array<{ key?: string }> }>("GET", "/v1/submissions", undefined, h.env.socket);
    expect(listed.submissions.map((s) => s.key)).toEqual([key]);

    // The evaluator ran in the contained child's slot with the documented spec.
    const spec = h.env.driver.containedSpecs[0]!;
    expect(spec).toMatchObject({ memoryMax: 512 * 1024 * 1024, timeoutMs: 6 * 60_000, maxStdoutBytes: 8 * 1024 * 1024 });
    expect(spec.args.slice(1, 3)).toEqual(["__loop-evaluate", "hub-janitor"]);
    expect(spec.env.GRAPHLOOM_HUB_SOCKET).toBeUndefined();
    expect(spec.env.GRAPHLOOM_HUB_STATE).toBeUndefined();

    // A second live tick the same day: the key is known, nothing is started, nothing new is submitted.
    const second = await h.run(["tick", "hub-housekeeping", "--json"]);
    const again = JSON.parse(second.out[0]!) as TickReport;
    expect(again.decisions).toEqual([expect.objectContaining({ action: "skip", key, reason: "live: already queued" })]);
    expect(again.submissions).toEqual([]);
    expect(h.env.service.hub.list().submissions).toHaveLength(1);

    // The decision log shows both ticks.
    const log = await hubRequest<{ entries: Array<{ dryRun: boolean; started: number; skipped: number }> }>("GET", "/v1/loops/hub-housekeeping/decisions?limit=5", undefined, h.env.socket);
    expect(log.entries.map((e) => [e.dryRun, e.started, e.skipped])).toEqual([[false, 0, 1], [false, 1, 0]]);
    expect(((await hubRequest<LoopStatus>("GET", "/v1/loops/hub-housekeeping", undefined, h.env.socket))).liveRuns).toBe(1);
    // No eval-directory or task directory outlives the tick's use of it in a way that breaks the next tick: the same eval dir is rebuilt.
    expect(await readdir(path.join(h.loopDir, "tasks"))).toHaveLength(1);
  }, 120_000);

  it("prints the submission on the CLI, and disable stops live ticks", async () => {
    const h = await hubWithLoop();
    h.env.driver.contained = plainContained;
    await h.run(["enable", "hub-housekeeping"]);
    const live = await h.run(["tick", "hub-housekeeping"]);
    expect(live.code, live.err.join("\n")).toBe(0);
    expect(live.text).toMatch(/^tick t-\S+ of loop hub-housekeeping at 20\d\d-\S+: decided: 1 to start, 0 skipped\n.*\n {2}started {5}day:\d{4}-\d\d-\d\d \(loop:hub-housekeeping:day:\d{4}-\d\d-\d\d:0\)\nsubmitted loop:hub-housekeeping:day:\d{4}-\d\d-\d\d:0: submission s-[0-9a-f-]{36}, run hub-[0-9a-f-]{36}$/m);
    expect((await h.run(["disable", "hub-housekeeping"])).text).toBe("loop hub-housekeeping is disabled");
    const refused = await h.run(["tick", "hub-housekeeping"]);
    expect(refused.code).toBe(1);
    expect(refused.err.join("\n")).toMatch(/is disabled: a live tick needs graphloom loop enable hub-housekeeping/);
    expect((await h.run(["tick", "hub-housekeeping", "--dry-run"])).code).toBe(0);
    expect(h.env.service.hub.list().submissions).toHaveLength(1);
  }, 120_000);

  it("startup recovery: a loop directory left with an intent the hub never saw is abandoned when the hub starts, and nothing is submitted", async () => {
    const h = await hubWithLoop(async (directory) => {
      const old = path.join(directory, "loops", "old");
      await mkdir(old, { recursive: true, mode: 0o700 });
      await writeFile(path.join(old, "state.json"), JSON.stringify({ schema: "graphloom-loop-v1", generations: {}, submissions: { "loop:old:x:0": { subject: "x", key: "loop:old:x:0", generation: 0, intentAt: "2026-11-29T10:00:00Z" } } }));
    });
    const state = JSON.parse(await readFile(path.join(h.env.directory, "loops", "old", "state.json"), "utf8")) as { submissions: Record<string, { abandonedAt?: string; runId?: string }> };
    expect(state.submissions["loop:old:x:0"]!.abandonedAt).toMatch(/^20\d\d-/);
    expect(state.submissions["loop:old:x:0"]!.runId).toBeUndefined();
    const log = (await readFile(path.join(h.env.directory, "loops", "old", "decisions.ndjson"), "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { result: { kind: string }; recovery: unknown[] });
    expect(log).toEqual([expect.objectContaining({ result: { kind: "recovered" }, recovery: [{ key: "loop:old:x:0", action: "abandoned" }] })]);
    expect(h.env.service.hub.list().submissions).toEqual([]);
  }, 60_000);
});

describe("a live tick whose evaluator child fails (the contained stand-in runs a broken child): blocked, nothing submitted", () => {
  const broken: Array<[string, string[], RegExp]> = [
    ["a timeout", ["-e", "process.stdin.once('data',()=>setInterval(()=>{},1000))"], /^evaluator failed: timed out after 360 s/],
    ["garbage output", ["-e", "process.stdin.once('data',()=>{console.log('garbage');process.exit(0)})"], /^evaluator failed: the evaluator's output is not JSON/],
    ["a non-zero exit", ["-e", "process.stdin.once('data',()=>{console.error('it broke');process.exit(5)})"], /^evaluator failed: the evaluator printed 0 lines/],
    ["too much output", ["-e", "process.stdin.once('data',()=>{process.stdout.write('x'.repeat(2000));setInterval(()=>{},1000)})"], /^evaluator failed: its output was more than/],
  ];
  it.each(broken)("%s", async (_name, args, message) => {
    const h = await hubWithLoop();
    h.env.driver.contained = (spec) => plainContained({ ...spec, executable: process.execPath, args, timeoutMs: 300, maxStdoutBytes: 1000 });
    await h.run(["enable", "hub-housekeeping"]);
    const reply = await h.run(["tick", "hub-housekeeping", "--json"]);
    const report = JSON.parse(reply.out[0]!) as TickReport;
    expect(report.result.kind).toBe("blocked");
    expect((report.result as { reason: string }).reason).toMatch(message);
    expect(report.submissions).toEqual([]);
    expect(h.env.service.hub.list().submissions).toEqual([]);
    expect(await readdir(h.loopDir)).not.toContain("state.json");
  }, 60_000);

  it("a driver that cannot contain the child blocks the tick (fails closed)", async () => {
    const h = await hubWithLoop();
    await h.run(["enable", "hub-housekeeping"]);
    const report = JSON.parse((await h.run(["tick", "hub-housekeeping", "--json"])).out[0]!) as TickReport;
    expect(report.result).toMatchObject({ kind: "blocked", reason: expect.stringMatching(/^evaluator failed: containment unavailable/) });
    expect(h.env.service.hub.list().submissions).toEqual([]);
  });
});
