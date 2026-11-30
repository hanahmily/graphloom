// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { spawn, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { confineWorker, confinementUnsupported } from "./confine.js";
import { HOST_SOCKET_GROUPS, hostSocketMasks, hostSocketPaths } from "./host-sockets.js";

const unsupported = await confinementUnsupported();
const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "gl-hs-")));
const work = path.join(root, "work");

beforeAll(() => mkdirSync(work, { recursive: true }));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A file standing in for a socket: the builder only asks whether the path exists. */
function touch(...parts: string[]): string {
  const p = path.join(root, ...parts);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, "");
  return p;
}

const maskedPaths = (args: string[]): string[] => args.filter((_, i) => args[i - 2] === "--ro-bind" && args[i - 1] === "/dev/null");

describe("host socket paths", () => {
  it("lists the well-known system, per-user and environment-named sockets", () => {
    const paths = hostSocketPaths([{ XDG_RUNTIME_DIR: "/xdg", DOCKER_HOST: "unix:///custom/docker.sock", GRAPHLOOM_HUB_SOCKET: "/hub/h.sock" }, { DOCKER_HOST: "tcp://host:2375" }], 1234);
    expect(paths.docker).toEqual(expect.arrayContaining([
      "/run/docker.sock", "/var/run/docker.sock", "/run/containerd/containerd.sock", "/run/podman/podman.sock",
      "/run/user/1234/docker.sock", "/run/user/1234/podman/podman.sock", "/xdg/docker.sock", "/xdg/podman/podman.sock", "/custom/docker.sock",
    ]));
    expect(paths.docker).not.toContain("tcp://host:2375");
    expect(paths.hub).toEqual(expect.arrayContaining(["/run/user/1234/graphloom/hub.sock", "/xdg/graphloom/hub.sock", "/hub/h.sock"]));
    expect(paths.docker).toEqual(expect.arrayContaining(["/run/lxd-installer.socket", "/var/lib/lxd/unix.socket", "/var/snap/lxd/common/lxd/unix.socket"]));
  });

  it("lists the session and system buses and systemd's private sockets, and the unix:path of DBUS_SESSION_BUS_ADDRESS", () => {
    const paths = hostSocketPaths([{ XDG_RUNTIME_DIR: "/xdg", DBUS_SESSION_BUS_ADDRESS: "unix:path=/elsewhere/bus,guid=abc" }, { DBUS_SESSION_BUS_ADDRESS: "unix:abstract=/tmp/dbus-x" }], 1234);
    expect(paths.bus).toEqual(expect.arrayContaining([
      "/run/user/1234/bus", "/run/user/1234/systemd/private", "/xdg/bus", "/xdg/systemd/private", "/run/dbus/system_bus_socket", "/run/systemd/private", "/elsewhere/bus",
    ]));
    expect(paths.bus.some((p) => p.includes("abstract") || p.includes("dbus-x"))).toBe(false);
  });
});

describe("host socket masks", () => {
  it("masks the paths that exist and skips the ones that do not", () => {
    const there = touch("docker.sock");
    const args = hostSocketMasks({ docker: [there, path.join(root, "missing.sock")], hub: [], bus: [] });
    expect(args).toEqual(["--ro-bind", "/dev/null", there]);
  });

  it("resolves links, so a path through a linked directory or a linked socket masks the real file", () => {
    const real = touch("run", "docker.sock");
    symlinkSync(path.join(root, "run"), path.join(root, "var-run"));
    symlinkSync(real, path.join(root, "link.sock"));
    const args = hostSocketMasks({ docker: [path.join(root, "var-run", "docker.sock"), path.join(root, "link.sock"), real], hub: [], bus: [] });
    expect(maskedPaths(args)).toEqual([real]);
  });

  it("never masks a directory, and masks each group by its own name", () => {
    const d = touch("d", "docker.sock");
    const h = touch("h", "hub.sock");
    expect(hostSocketMasks({ docker: [path.dirname(d)], hub: [], bus: [] })).toEqual([]);
    expect(maskedPaths(hostSocketMasks({ docker: [d], hub: [h], bus: [] }))).toEqual([d, h]);
    expect(maskedPaths(hostSocketMasks({ docker: [d], hub: [h], bus: [] }, ["docker"]))).toEqual([h]);
    expect(maskedPaths(hostSocketMasks({ docker: [d], hub: [h], bus: [] }, ["hub"]))).toEqual([d]);
    expect(hostSocketMasks({ docker: [d], hub: [h], bus: [] }, [...HOST_SOCKET_GROUPS])).toEqual([]);
  });

  it("is part of every confined launch, and the opt-out removes exactly the exposed group", () => {
    const d = touch("l", "docker.sock");
    const h = touch("l", "hub.sock");
    const launch = (expose?: readonly ("docker" | "hub" | "bus")[]) =>
      maskedPaths(
        confineWorker({
          command: "true", args: [], env: {}, cwd: work, scratchDir: path.join(root, "scratch-l"), writable: [work], keepUserState: false,
          hostSocketPaths: { docker: [d], hub: [h], bus: [] },
          ...(expose !== undefined ? { exposeHostSockets: expose } : {}),
        }).args,
      );
    expect(launch()).toEqual([d, h]);
    expect(launch([])).toEqual([d, h]);
    expect(launch(["bus"])).toEqual([d, h]);
    expect(launch(["docker"])).toEqual([h]);
    expect(launch(["docker", "hub"])).toEqual([]);
  });
});

const connectScript = (socket: string) => `require("net").connect(${JSON.stringify(socket)}).on("connect",()=>{console.log("connected");process.exit(0)}).on("error",e=>{console.log(e.code);process.exit(3)})`;

/** Run a node one-liner that connect()s to `socket`, under the confinement. */
function connectUnder(socket: string, env: NodeJS.ProcessEnv, expose?: readonly ("docker" | "hub" | "bus")[]): Promise<{ status: number | null; stdout: string }> {
  const launch = confineWorker({
    command: process.execPath, args: ["-e", connectScript(socket)], env: { ...process.env, ...env }, cwd: work, scratchDir: path.join(root, "scratch-r"),
    writable: [work], readPaths: [work], keepUserState: false,
    ...(expose !== undefined ? { exposeHostSockets: expose } : {}),
  });
  // Asynchronous: the test's own server answers while the job runs.
  return new Promise((resolve) => {
    const child = spawn(launch.command, launch.args, { env: launch.env, cwd: work, stdio: ["ignore", "pipe", "ignore", "pipe"] });
    let stdout = "";
    child.stdout!.on("data", (c: Buffer) => (stdout += c.toString()));
    child.on("close", (status) => resolve({ status, stdout: stdout.trim() }));
  });
}

describe.skipIf(unsupported !== undefined)("a confined job and a host socket", () => {
  let server: Server;
  let dockerServer: Server;
  let hub: string;
  let docker: string;
  beforeAll(async () => {
    hub = path.join(root, "hub.sock");
    docker = path.join(root, "dock.sock");
    const serve = (s: import("node:net").Socket) => void s.on("error", () => {}).end("hi");
    server = createServer(serve);
    await new Promise<void>((resolve) => server.listen(hub, resolve));
    await new Promise<void>((resolve) => { dockerServer = createServer(serve).listen(docker, resolve); });
  });
  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => dockerServer.close(resolve));
  });

  it("control: unconfined, the socket connects", async () => {
    const out = spawnSync(process.execPath, ["-e", `require("net").connect(${JSON.stringify(hub)}).on("connect",()=>{console.log("connected");process.exit(0)}).on("error",e=>{console.log(e.code);process.exit(3)})`], { encoding: "utf8" });
    expect(out.stdout.trim()).toBe("connected");
  });

  it("cannot connect to the hub socket named by GRAPHLOOM_HUB_SOCKET by default, and can with the hub opt-out", async () => {
    const env = { GRAPHLOOM_HUB_SOCKET: hub };
    const denied = await connectUnder(hub, env);
    expect(denied.status).toBe(3);
    expect(["ECONNREFUSED", "ENOENT", "ENXIO"]).toContain(denied.stdout);
    expect(await connectUnder(hub, env, ["docker"])).toMatchObject({ status: 3 });
    expect(await connectUnder(hub, env, ["hub"])).toEqual({ status: 0, stdout: "connected" });
  });

  it("masks a hub socket named only in the runner process environment, and one named only in the job environment", async () => {
    const own = path.join(root, "own-hub.sock");
    const ownServer = createServer((s) => void s.on("error", () => {}).end("hi"));
    await new Promise<void>((resolve) => ownServer.listen(own, resolve));
    try {
      // Named only in process.env: the job's environment is empty of it.
      const before = process.env.GRAPHLOOM_HUB_SOCKET;
      process.env.GRAPHLOOM_HUB_SOCKET = own;
      try {
        const launch = confineWorker({ command: "true", args: [], env: {}, cwd: work, scratchDir: path.join(root, "scratch-e"), writable: [work], keepUserState: false });
        expect(launch.args.join(" ")).toContain(`--ro-bind /dev/null ${own}`);
        expect((await connectUnder(own, {})).status).toBe(3);
      } finally {
        if (before === undefined) delete process.env.GRAPHLOOM_HUB_SOCKET;
        else process.env.GRAPHLOOM_HUB_SOCKET = before;
      }
      // Named only in the job's environment.
      const launch = confineWorker({ command: "true", args: [], env: { GRAPHLOOM_HUB_SOCKET: own }, cwd: work, scratchDir: path.join(root, "scratch-e"), writable: [work], keepUserState: false });
      expect(launch.args.join(" ")).toContain(`--ro-bind /dev/null ${own}`);
    } finally {
      await new Promise((resolve) => ownServer.close(resolve));
    }
  });

  it("cannot connect to a stand-in session bus named by DBUS_SESSION_BUS_ADDRESS or found as $XDG_RUNTIME_DIR/bus, unless the bus group is exposed", async () => {
    const runtime = path.join(root, "runtime");
    mkdirSync(runtime, { recursive: true });
    const bus = path.join(runtime, "bus");
    const busServer = createServer((s) => void s.on("error", () => {}).end("hi"));
    await new Promise<void>((resolve) => busServer.listen(bus, resolve));
    try {
      for (const env of [{ DBUS_SESSION_BUS_ADDRESS: `unix:path=${bus}` }, { XDG_RUNTIME_DIR: runtime }]) {
        expect((await connectUnder(bus, env)).status).toBe(3);
        expect((await connectUnder(bus, env, ["docker", "hub"])).status).toBe(3);
        expect(await connectUnder(bus, env, ["bus"])).toEqual({ status: 0, stdout: "connected" });
      }
    } finally {
      await new Promise((resolve) => busServer.close(resolve));
    }
  });

  it("cannot connect to the socket named by DOCKER_HOST=unix:// by default, and can with the docker opt-out", async () => {
    const env = { DOCKER_HOST: `unix://${docker}` };
    expect((await connectUnder(docker, env)).status).toBe(3);
    expect((await connectUnder(docker, env, ["hub"])).status).toBe(3);
    expect(await connectUnder(docker, env, ["docker"])).toEqual({ status: 0, stdout: "connected" });
  });

  const uid = process.getuid?.() ?? 0;
  const userManager = existsSync(`/run/user/${uid}/systemd/private`) && existsSync(`/run/user/${uid}/bus`) && spawnSync("systemd-run", ["--version"]).status === 0;
  it.skipIf(!userManager)("real host: a confined job cannot start a unit under the user's systemd manager (the session bus escape)", () => {
    const attempt = (command: string[]) => {
      const launch = confineWorker({
        command: "systemd-run", args: ["--user", "--quiet", "--wait", "--pipe", "--collect", ...command], env: { ...process.env, XDG_RUNTIME_DIR: `/run/user/${uid}` }, cwd: work,
        scratchDir: path.join(root, "scratch-s"), writable: [work], readPaths: [work], keepUserState: false,
      });
      return spawnSync(launch.command, launch.args, { env: launch.env, cwd: work, encoding: "utf8", stdio: ["ignore", "pipe", "pipe", "pipe"], timeout: 30_000 });
    };
    const started = attempt(["true"]);
    console.log(`systemd-run true: status ${started.status}, stderr ${JSON.stringify(started.stderr.trim().slice(0, 160))}`);
    expect(started.status).not.toBe(0);
    const escaped = attempt(["docker", "version", "--format", "ESCAPED {{.Server.Version}}"]);
    expect(escaped.stdout).not.toContain("ESCAPED");
    expect(escaped.status).not.toBe(0);
  });

  const dockerSock = existsSync("/run/docker.sock") && spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8" }).status === 0;
  it.skipIf(!dockerSock)("real host: docker version through a confined job fails by default and works with the docker opt-out", async () => {
    const version = (expose?: readonly ("docker" | "hub" | "bus")[]) => {
      const launch = confineWorker({
        command: "docker", args: ["version", "--format", "{{.Server.Version}}"], env: { ...process.env }, cwd: work, scratchDir: path.join(root, "scratch-d"),
        writable: [work], readPaths: [work], keepUserState: false,
        ...(expose !== undefined ? { exposeHostSockets: expose } : {}),
      });
      // `bwrap` reports its status on fd 3.
      return spawnSync(launch.command, launch.args, { env: launch.env, cwd: work, encoding: "utf8", stdio: ["ignore", "pipe", "pipe", "pipe"] });
    };
    const blocked = version();
    console.log(`default: status ${blocked.status}, stdout ${JSON.stringify(blocked.stdout.trim())}, stderr ${JSON.stringify(blocked.stderr.trim().slice(0, 160))}`);
    expect(blocked.stdout.trim()).toBe("");
    expect(blocked.status).not.toBe(0);
    const allowed = version(["docker"]);
    console.log(`docker exposed: status ${allowed.status}, stdout ${JSON.stringify(allowed.stdout.trim())}`);
    expect(allowed.status).toBe(0);
    expect(allowed.stdout.trim()).not.toBe("");
  });
});
