// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { confinementUnsupported } from "@graphloom/runner";
import { hubRequest } from "../src/hub-client.js";
import type { LoopStatus, TickReport } from "../src/hub-loops.js";
import { loopCommand } from "../src/loop-cli.js";
import { rehearse } from "../src/rehearsal.js";
import { RUNNER_CONFIG_ENV } from "../src/runner-config.js";
import { fakeRunnerConfig, writeFakeCodingAgents } from "./fixtures/fake-coding-agents.js";
import { fakeInput, plainContained, socketEnvironment } from "./hub-test-env.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { vi.unstubAllEnvs(); while (cleanups.length) await cleanups.pop()!(); });
const janitor = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "examples", "plugins", "hub-janitor");
const shipped = path.join(janitor, "loops", "hub-housekeeping.json");
const unsupported = await confinementUnsupported();
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** A real temp hub (the fake driver) and the janitor's shipped loop file copied next to the bundle, as the operator's runbook says. */
async function hub() {
  const work = await mkdtemp(path.join(os.tmpdir(), "gl-janitor-loop-"));
  cleanups.push(() => rm(work, { recursive: true, force: true }));
  await mkdir(path.join(work, "plugins"));
  await symlink(janitor, path.join(work, "plugins", "hub-janitor"));
  const file = path.join(work, "hub-housekeeping.json");
  await copyFile(shipped, file);
  const env = await socketEnvironment(cleanups, 0, undefined, (taskFile) => { const task = readFileSync(taskFile, "utf8"); return { ...fakeInput(taskFile), task, taskDigest: sha(task) }; });
  env.driver.contained = plainContained;
  const run = async (argv: string[]) => {
    const out: string[] = [], err: string[] = [];
    const code = await loopCommand([...argv, "--socket", env.socket], (l) => out.push(l), (l) => err.push(l), { pollMs: 100, timeoutMs: 120_000 });
    return { code, out, err, text: out.join("\n") };
  };
  return { env, run, file, work, loopDir: path.join(env.directory, "loops", "hub-housekeeping") };
}

describe("the shipped hub-housekeeping loop definition", () => {
  it("is the documented daily definition, and the plugin publishes loops/", () => {
    const definition = JSON.parse(readFileSync(shipped, "utf8")) as Record<string, unknown>;
    expect(definition).toMatchObject({ name: "hub-housekeeping", every: "1d", graph: "hub-janitor", profile: "default", sink: "hub", limits: { maxStartsPerTick: 1, maxLiveRuns: 1, maxStartsPerDay: 1 } });
    expect((JSON.parse(readFileSync(path.join(janitor, "package.json"), "utf8")) as { files: string[] }).files).toContain("loops");
  });
});

describe.skipIf(unsupported !== undefined)("the janitor as the first loop on a real temp hub", () => {
  it("loop add resolves profile default from the bundle, then dry-run, live and rehearsal ticks start one run a day", async () => {
    const h = await hub();
    const added = await h.run(["add", h.file]);
    expect(added.code, added.err.join("\n")).toBe(0);
    const status = await hubRequest<LoopStatus & { profile?: { source: string } }>("GET", "/v1/loops/hub-housekeeping", undefined, h.env.socket);
    expect(status.profile?.source ?? JSON.stringify(status)).toContain(path.join("hub-janitor", "profiles", "default.json"));
    expect(await readFile(path.join(h.loopDir, "profile.json"), "utf8")).toBe(await readFile(path.join(janitor, "profiles", "default.json"), "utf8"));

    // Dry run: decides, submits nothing.
    expect((await h.run(["enable", "hub-housekeeping", "--dry-run"])).code).toBe(0);
    const dry = JSON.parse((await h.run(["tick", "hub-housekeeping", "--dry-run", "--json"])).out[0]!) as TickReport;
    const day = dry.now.slice(0, 10);
    const key = `loop:hub-housekeeping:day:${day}:0`;
    expect(dry).toMatchObject({ dryRun: true, result: { kind: "decided" }, decisions: [{ subject: `day:${day}`, action: "start", key }] });
    expect(h.env.service.hub.list().submissions).toEqual([]);

    // Rehearsal: a rehearsal submission under its own key scope; the real scope stays empty.
    expect((await h.run(["enable", "hub-housekeeping", "--rehearsal"])).code).toBe(0);
    const rehearsal = JSON.parse((await h.run(["tick", "hub-housekeeping", "--json"])).out[0]!) as TickReport;
    expect(rehearsal).toMatchObject({ rehearsal: true, decisions: [{ action: "start", key }] });
    expect(rehearsal.submissions).toHaveLength(1);
    expect(h.env.service.hub.lookupKey(key, true)).toBeDefined();
    expect(h.env.service.hub.lookupKey(key, false)).toBeUndefined();

    // Live: ONE janitor submission under the day key; a second tick the same day starts nothing.
    expect((await h.run(["enable", "hub-housekeeping"])).text).toBe("loop hub-housekeeping is enabled (live)");
    const live = JSON.parse((await h.run(["tick", "hub-housekeeping", "--json"])).out[0]!) as TickReport;
    expect(live).toMatchObject({ dryRun: false, decisions: [{ action: "start", key }] });
    expect(live.submissions).toHaveLength(1);
    const found = h.env.service.hub.lookupKey(key, false)!;
    expect(found).toMatchObject({ archived: false, id: live.submissions![0]!.submissionId });
    const stored = h.env.service.hub.inspect(found.id);
    expect(await readFile(stored.input.taskFile, "utf8")).toBe(`graph: hub-janitor\nconfig: profile.json\nrequest: "Hub housekeeping for day:${day}."\n`);
    const again = JSON.parse((await h.run(["tick", "hub-housekeeping", "--json"])).out[0]!) as TickReport;
    expect(again.decisions).toEqual([expect.objectContaining({ action: "skip", key })]);
    expect(again.submissions).toEqual([]);
    expect(h.env.service.hub.list().submissions.filter((s) => s.key === key)).toHaveLength(1);
    expect((await hubRequest<LoopStatus>("GET", "/v1/loops/hub-housekeeping", undefined, h.env.socket)).liveRuns).toBe(1);

    // The loop-built task is sufficient for the graph: it rehearses to ready (offline, stand-ins) from its task directory.
    const tasks = path.join(h.loopDir, "tasks");
    const [taskName] = await readdir(tasks);
    const agents = await writeFakeCodingAgents(h.work);
    const runnerConfig = path.join(h.work, "runner.json");
    await writeFile(runnerConfig, JSON.stringify(fakeRunnerConfig(agents)));
    vi.stubEnv(RUNNER_CONFIG_ENV, runnerConfig);
    const report = await rehearse(path.join(tasks, taskName!, "task.yaml"), { scenario: "happy", offline: true });
    expect(report.convergence).toMatchObject({ met: true, actual: { status: "succeeded", receipts: ["inspect", "plan", "apply", "report"] } });
    expect(report.verdict).toBe("ready");
  }, 240_000);
});
