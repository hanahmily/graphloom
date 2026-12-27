// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The one live check of docs/design-hub-run-separation.md §5, opt-in (`GRAPHLOOM_LIVE_SYSTEMD=1`; it needs a real systemd
 * user manager): a launch unit, started the way the hub starts one (`systemd-run --user`, its own unit, in a slice of its own, its log
 * appended by the unit), survives `systemctl --user restart` of a stand-in hub unit, and its log keeps growing. Everything lives in
 * a scratch directory with uniquely named units; the test stops only its own units.
 */
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { launchUnitName } from "@graphloom/hub";
import { shortTmp } from "./launch-control.js";

const run = promisify(execFile);
const live = process.env.GRAPHLOOM_LIVE_SYSTEMD === "1";
const user = (args: string[]) => run("systemctl", ["--user", ...args]).then((r) => r.stdout, (error: { stdout?: string; stderr?: string }) => { throw new Error(`systemctl --user ${args.join(" ")}: ${error.stderr ?? error.stdout ?? ""}`); });
const property = async (unit: string, name: string) => (await user(["show", `--property=${name}`, "--value", unit])).trim();

describe.skipIf(!live)("live systemd: a launch outlives a restart of the hub's unit", () => {
  const suffix = randomBytes(4).toString("hex");
  const hubUnit = `graphloom-livetest-hub-${suffix}`;
  const hubId = `h-${randomBytes(4).toString("hex")}0000-0000-0000-0000-000000000000`;
  const launchUnit = launchUnitName(hubId, `l-${randomUUID()}`);
  // A slice of this test's own, standing in for graphloom-launches.slice: the live hub's slice is never touched.
  const slice = `graphloom-livetest-${suffix}.slice`;
  let scratch: string | undefined;
  afterAll(async () => {
    // Only this test's own units.
    for (const unit of [launchUnit, hubUnit, slice]) await run("systemctl", ["--user", "stop", unit]).catch(() => undefined);
    if (scratch !== undefined) await rm(scratch, { recursive: true, force: true });
  });

  it("keeps the launch's process and invocation across the hub's restart, and its log keeps growing", async () => {
    scratch = await mkdtemp(path.join(shortTmp(), "gl-live-"));
    const sleeper = path.join(scratch, "sleeper.mjs");
    await writeFile(sleeper, "let i = 0; setInterval(() => console.error(`tick ${++i} ${Date.now()}`), 100);\n");
    const log = path.join(scratch, "launch.stderr.log");
    const start = (unit: string, extra: string[]) => run("systemd-run", ["--user", `--unit=${unit}`, "--collect", "--quiet", "--property=Type=exec", ...extra, "--", process.execPath, sleeper]);
    // The stand-in hub: a unit of its own, restartable.
    await start(hubUnit, ["--property=KillMode=mixed", "--property=TimeoutStopSec=15", `--property=StandardError=append:${path.join(scratch, "hub.stderr.log")}`]);
    // The launch: a sibling unit, as the hub starts one (Delegate, control-group kill, its log appended by the unit itself).
    await start(launchUnit, [`--slice=${slice}`, "--property=Delegate=yes", "--property=KillMode=control-group", `--property=StandardError=append:${log}`]);
    const before = { pid: await property(launchUnit, "MainPID"), invocation: await property(launchUnit, "InvocationID"), hubPid: await property(hubUnit, "MainPID") };
    expect(Number(before.pid)).toBeGreaterThan(0);
    const growing = async (minimum: number) => { const until = Date.now() + 10_000; let size = 0; while (Date.now() < until) { size = (await stat(log)).size; if (size > minimum) return size; await new Promise((resolve) => setTimeout(resolve, 100)); } throw new Error(`the launch log did not grow past ${minimum} bytes`); };
    const first = await growing(0);
    await user(["restart", hubUnit]);
    expect(await property(hubUnit, "MainPID")).not.toBe(before.hubPid);
    // The launch is the same process in the same invocation, and still writing.
    expect(await property(launchUnit, "MainPID")).toBe(before.pid);
    expect(await property(launchUnit, "InvocationID")).toBe(before.invocation);
    expect(await property(launchUnit, "ActiveState")).toBe("active");
    // The launch is in its slice, a sibling of the hub's unit and not its child, so the restart left the slice running too.
    expect(await property(launchUnit, "Slice")).toBe(slice);
    expect(await property(slice, "ActiveState")).toBe("active");
    expect(await property(hubUnit, "Slice")).not.toBe(slice);
    expect(await property(launchUnit, "ControlGroup")).toContain(`/${slice}/`);
    await growing(first);
    expect((await readFile(log, "utf8")).split("\n").filter((line) => line.startsWith("tick ")).length).toBeGreaterThan(1);
  }, 60_000);
});
