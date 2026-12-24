// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The hub doctor's `systemd user units` check (docs/design-hub-run-separation.md §3.1): systemd-run and a reachable user
 * manager, found on the hub's PATH. Tests put the fake systemd (or a one-line stub) first on a temporary PATH; the host's
 * own systemd is never asked.
 */
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { installFakeSystemd } from "@graphloom/hub";
import type { HubDoctorResult } from "../src/hub-environment.js";
import { hubRequest } from "../src/hub-client.js";
import { serveHub, type HubService } from "../src/hub-server.js";
import { systemdCheck } from "../src/hub-systemd.js";
import { SocketTestDriver } from "./hub-test-env.js";
import { shortTmp } from "./launch-control.js";

const folders: string[] = [];
const services: HubService[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) await service.close().catch(() => undefined);
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});
async function temp(): Promise<string> { const dir = await mkdtemp(path.join(shortTmp(), "gl-sysd-")); folders.push(dir); return dir; }
/** A PATH holding only the stubs (plus `sh` for the wrappers), so the host's systemd is never reached. */
function stubPath(bin: string): string { return `${bin}:/usr/bin:/bin`; }
async function oneLineStub(directory: string, version: string): Promise<string> {
  const bin = path.join(directory, "bin"); await mkdir(bin, { recursive: true });
  await writeFile(path.join(bin, "systemd-run"), `#!/bin/sh\necho '${version}'\n`); await chmod(path.join(bin, "systemd-run"), 0o755);
  await writeFile(path.join(bin, "systemctl"), "#!/bin/sh\nexit 0\n"); await chmod(path.join(bin, "systemctl"), 0o755);
  return bin;
}

describe("the hub doctor's systemd user units check", () => {
  it("passes with systemd-run and a user manager, naming the systemd version", async () => {
    const fake = await installFakeSystemd(await temp());
    const check = await systemdCheck({ PATH: fake.path("") });
    expect(check).toMatchObject({ section: "host", name: "systemd user units", status: "pass" });
    expect(check.detail).toContain("systemd 255");
    expect(check.fix).toBeUndefined();
  });

  it("warns when systemd is older than 243 (OOMPolicy)", async () => {
    const bin = await oneLineStub(await temp(), "systemd 242 (242)");
    const check = await systemdCheck({ PATH: stubPath(bin) });
    expect(check).toMatchObject({ status: "warn", fix: expect.stringContaining("243") });
    expect(check.detail).toContain("OOMPolicy needs systemd 243");
  });

  it("fails naming what is missing: no systemd-run, no user manager", async () => {
    const empty = path.join(await temp(), "empty"); await mkdir(empty);
    expect(await systemdCheck({ PATH: empty })).toMatchObject({ status: "fail", detail: expect.stringContaining("systemd-run is not on the hub's PATH"), fix: expect.any(String) });
    const fake = await installFakeSystemd(await temp());
    await fake.noManager();
    const noManager = await systemdCheck({ PATH: fake.path("") });
    expect(noManager).toMatchObject({ status: "fail", detail: expect.stringContaining("no systemd user manager is reachable") });
    expect(noManager.detail).toContain("Failed to connect to bus");
    expect(noManager.fix).toContain("enable-linger");
  });

  it("is added to the hub's own /v1/doctor in the host section, and a failure fails the doctor", async () => {
    const directory = await temp();
    const fake = await installFakeSystemd(path.join(directory, "fake"));
    const doctor = async (): Promise<HubDoctorResult> => ({ exitCode: 0, report: { ok: true, checks: [{ section: "host", name: "git", status: "pass", detail: "git" }, { section: "task", name: "graph", status: "pass", detail: "hello" }], available: [], viable: { defaultHarness: [], enable: [], supervisors: [] } } });
    const start = async (name: string, PATH: string) => {
      const dir = path.join(directory, name); await mkdir(dir, { mode: 0o700 });
      const service = await serveHub({
        config: { directory: dir, socket: path.join(dir, "hub.sock"), cgroupRoot: "/not-used", maxConcurrentRuns: 1, retry: { automatic: true, maxAutomaticResumes: 1, maxElapsedMs: 60000, baseDelayMs: 1000, maxDelayMs: 10000 }, pollIntervalMs: 1000, shutdownGraceMs: 0 },
        driver: new SocketTestDriver(), doctor, environment: { HOME: dir, PATH },
      });
      services.push(service);
      return service.socket;
    };
    const good = await hubRequest<HubDoctorResult>("POST", "/v1/doctor", {}, await start("good", fake.path("")));
    const names = good.report.checks.map((check) => `${check.section}/${check.name}`);
    expect(names.indexOf("host/systemd user units")).toBeGreaterThan(names.indexOf("host/git")); expect(names.indexOf("host/systemd user units")).toBeLessThan(names.indexOf("task/graph"));
    expect(good.report.checks.find((check) => check.name === "systemd user units")).toMatchObject({ status: "pass" });
    expect(good.exitCode).toBe(0);
    await fake.noManager();
    const bad = await hubRequest<HubDoctorResult>("POST", "/v1/doctor", {}, await start("bad", fake.path("")));
    expect(bad.report.checks.find((check) => check.name === "systemd user units")).toMatchObject({ status: "fail", detail: expect.stringContaining("no systemd user manager is reachable") });
    expect(bad.exitCode).toBe(1);
    expect(bad.report.ok).toBe(false);
  });
});
