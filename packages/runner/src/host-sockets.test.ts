// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { spawn, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { confineWorker, confinementUnsupported } from "./confine.js";
import { HOST_SOCKET_GROUPS, hostSocketMasks, hostSocketPaths, type HostSocketGroup, type HostSocketPaths } from "./host-sockets.js";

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

type Group = HostSocketGroup;
const none = { docker: [], hub: [], bus: [], agents: [] };
/** Socket files per group, no directories. */
const files = (f: Partial<Record<Group, string[]>>): HostSocketPaths => ({ files: { ...none, ...f }, dirs: none });
/** Socket directories per group, no files. */
const dirs = (d: Partial<Record<Group, string[]>>): HostSocketPaths => ({ files: none, dirs: { ...none, ...d } });

const maskedPaths = (args: string[]): string[] => args.filter((_, i) => args[i - 2] === "--ro-bind" && args[i - 1] === "/dev/null");

describe("host socket paths", () => {
  it("lists the well-known system, per-user and environment-named sockets", () => {
    const { files: paths } = hostSocketPaths([{ XDG_RUNTIME_DIR: "/xdg", DOCKER_HOST: "unix:///custom/docker.sock", GRAPHLOOM_HUB_SOCKET: "/hub/h.sock" }, { DOCKER_HOST: "tcp://host:2375" }], 1234);
    expect(paths.docker).toEqual(expect.arrayContaining([
      "/run/docker.sock", "/var/run/docker.sock", "/run/containerd/containerd.sock", "/run/podman/podman.sock",
      "/run/user/1234/docker.sock", "/run/user/1234/podman/podman.sock", "/xdg/docker.sock", "/xdg/podman/podman.sock", "/custom/docker.sock",
    ]));
    expect(paths.docker).not.toContain("tcp://host:2375");
    expect(paths.hub).toEqual(["/hub/h.sock"]);
    expect(hostSocketPaths([{ XDG_RUNTIME_DIR: "/xdg" }], 1234).dirs.hub).toEqual(expect.arrayContaining(["/run/user/1234/graphloom", "/xdg/graphloom"]));
    expect(paths.docker).toEqual(expect.arrayContaining(["/run/lxd-installer.socket", "/var/lib/lxd/unix.socket", "/var/snap/lxd/common/lxd/unix.socket"]));
  });

  it("lists the session and system buses and systemd's private sockets, and the unix:path of DBUS_SESSION_BUS_ADDRESS", () => {
    const { files: paths } = hostSocketPaths([{ XDG_RUNTIME_DIR: "/xdg", DBUS_SESSION_BUS_ADDRESS: "unix:path=/elsewhere/bus,guid=abc" }, { DBUS_SESSION_BUS_ADDRESS: "unix:abstract=/tmp/dbus-x" }], 1234);
    expect(paths.bus).toEqual(expect.arrayContaining([
      "/run/user/1234/bus", "/run/user/1234/systemd/private", "/xdg/bus", "/xdg/systemd/private", "/run/dbus/system_bus_socket", "/run/systemd/private", "/elsewhere/bus",
    ]));
    expect(paths.bus.some((p) => p.includes("abstract") || p.includes("dbus-x"))).toBe(false);
  });
});

describe("host socket paths: agents and directories", () => {
  it("lists gpg-agent, dirmngr and ssh-agent sockets, under the runtime directory, GNUPGHOME and the home", () => {
    const { files: f, dirs: d } = hostSocketPaths([{ XDG_RUNTIME_DIR: "/xdg", HOME: "/home/u", GNUPGHOME: "/gh", SSH_AUTH_SOCK: "/tmp/ssh-AbC123/agent.42" }, { SSH_AUTH_SOCK: "/other/agent.sock" }], 1234, ["/h2"]);
    expect(d.agents).toEqual(expect.arrayContaining(["/xdg/gnupg", "/run/user/1234/gnupg", "/tmp/ssh-AbC123"]));
    expect(f.agents).toEqual(expect.arrayContaining([
      "/tmp/ssh-AbC123/agent.42", "/other/agent.sock", "/xdg/openssh_agent", "/xdg/ssh-agent.socket",
      "/home/u/.gnupg/S.gpg-agent", "/home/u/.gnupg/S.gpg-agent.ssh", "/home/u/.gnupg/S.gpg-agent.extra", "/home/u/.gnupg/S.gpg-agent.browser", "/home/u/.gnupg/S.dirmngr", "/home/u/.gnupg/S.keyboxd",
      "/h2/.gnupg/S.gpg-agent", "/gh/S.gpg-agent", "/gh/S.dirmngr",
    ]));
    // A directory an environment variable points into is not hidden whole unless it is ssh-agent's own.
    expect(d.agents).not.toContain("/other");
  });

  it("hides whole only directories that hold nothing but sockets and their state", () => {
    const { files: f, dirs: d } = hostSocketPaths([{ XDG_RUNTIME_DIR: "/xdg", GRAPHLOOM_HUB_SOCKET: "/hub/h.sock", DOCKER_HOST: "unix:///custom/docker.sock" }], 1234);
    expect(d.docker).toEqual(expect.arrayContaining(["/run/docker", "/run/containerd", "/run/podman", "/xdg/docker", "/xdg/podman"]));
    expect(d.hub).toEqual(expect.arrayContaining(["/xdg/graphloom"]));
    expect(d.bus).toEqual(["/run/dbus"]);
    for (const dir of [...d.docker, ...d.hub, ...d.bus, ...d.agents]) expect(["/run", "/var/run", "/xdg", "/run/systemd", "/xdg/systemd", "/hub", "/custom"]).not.toContain(dir);
    // The sockets directly in /run, and the ones named by the environment, stay file masks.
    expect(f.docker).toEqual(expect.arrayContaining(["/run/docker.sock", "/var/run/docker.sock", "/custom/docker.sock"]));
    expect(f.hub).toContain("/hub/h.sock");
    expect(f.bus).toEqual(expect.arrayContaining(["/run/systemd/private", "/xdg/systemd/private", "/xdg/bus"]));
  });
});

describe("host socket masks", () => {
  it("hides a directory that exists whole and read-only, and masks no socket file inside it again", () => {
    const sock = touch("dd", "S.gpg-agent");
    const dir = path.dirname(sock);
    const other = touch("elsewhere", "agent.sock");
    const args = hostSocketMasks({ files: { ...none, agents: [sock, other] }, dirs: { ...none, agents: [dir, path.join(root, "absent-dir")] } });
    expect(args).toEqual(["--tmpfs", dir, "--remount-ro", dir, "--ro-bind", "/dev/null", other]);
    expect(hostSocketMasks({ files: none, dirs: { ...none, agents: [dir] } }, ["agents"])).toEqual([]);
    expect(hostSocketMasks({ files: none, dirs: { ...none, hub: [dir] } }, ["agents"])).toEqual(["--tmpfs", dir, "--remount-ro", dir]);
  });

  it("falls back to the socket files inside a directory a kept path holds or sits in", async () => {
    const dir = path.join(root, "kd");
    mkdirSync(path.join(dir, "sub"), { recursive: true });
    const sock = path.join(dir, "sub", "x.sock");
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(sock, resolve));
    try {
      const spec = { files: none, dirs: { ...none, docker: [dir] } };
      expect(hostSocketMasks(spec, [], [path.join(dir, "sub")])).toEqual(["--ro-bind", "/dev/null", sock]);
      expect(hostSocketMasks(spec, [], [root])).toEqual(["--ro-bind", "/dev/null", sock]);
      expect(hostSocketMasks(spec, [], [path.join(root, "unrelated")])).toEqual(["--tmpfs", dir, "--remount-ro", dir]);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("masks the target of a link in a hidden directory, and leaves a directory holding another group's exposed socket to file masks", async () => {
    const dir = path.join(root, "ld");
    mkdirSync(dir, { recursive: true });
    const target = touch("elsewhere2", "real.sock");
    symlinkSync(target, path.join(dir, "hub.sock"));
    expect(hostSocketMasks(dirs({ hub: [dir] }))).toEqual(["--tmpfs", dir, "--remount-ro", dir, "--ro-bind", "/dev/null", target]);
    // `agents` exposed with its socket in the hub's directory: the directory is not hidden whole.
    const mine = path.join(dir, "ssh.sock");
    const srv = createServer();
    await new Promise<void>((resolve) => srv.listen(mine, resolve));
    try {
      const spec = { files: { ...none, agents: [mine] }, dirs: { ...none, hub: [dir] } };
      expect(hostSocketMasks(spec, ["agents"])).toEqual(["--ro-bind", "/dev/null", target]);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  it("masks the paths that exist and skips the ones that do not", () => {
    const there = touch("docker.sock");
    const args = hostSocketMasks(files({ docker: [there, path.join(root, "missing.sock")] }));
    expect(args).toEqual(["--ro-bind", "/dev/null", there]);
  });

  it("resolves links, so a path through a linked directory or a linked socket masks the real file", () => {
    const real = touch("run", "docker.sock");
    symlinkSync(path.join(root, "run"), path.join(root, "var-run"));
    symlinkSync(real, path.join(root, "link.sock"));
    const args = hostSocketMasks(files({ docker: [path.join(root, "var-run", "docker.sock"), path.join(root, "link.sock"), real] }));
    expect(maskedPaths(args)).toEqual([real]);
  });

  it("never masks a directory listed as a file, and masks each group by its own name", () => {
    const d = touch("d", "docker.sock");
    const h = touch("h", "hub.sock");
    expect(hostSocketMasks(files({ docker: [path.dirname(d)] }))).toEqual([]);
    expect(maskedPaths(hostSocketMasks(files({ docker: [d], hub: [h] })))).toEqual([d, h]);
    expect(maskedPaths(hostSocketMasks(files({ docker: [d], hub: [h] }), ["docker"]))).toEqual([h]);
    expect(maskedPaths(hostSocketMasks(files({ docker: [d], hub: [h] }), ["hub"]))).toEqual([d]);
    expect(hostSocketMasks(files({ docker: [d], hub: [h] }), [...HOST_SOCKET_GROUPS])).toEqual([]);
  });

  it("is part of every confined launch, and the opt-out removes exactly the exposed group", () => {
    const d = touch("l", "docker.sock");
    const h = touch("l", "hub.sock");
    const launch = (expose?: readonly Group[]) =>
      maskedPaths(
        confineWorker({
          command: "true", args: [], env: {}, cwd: work, scratchDir: path.join(root, "scratch-l"), writable: [work], keepUserState: false,
          hostSocketPaths: files({ docker: [d], hub: [h] }),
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
function connectUnder(socket: string, env: NodeJS.ProcessEnv, expose?: readonly Group[]): Promise<{ status: number | null; stdout: string }> {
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

  describe("credential agents and socket directories", () => {
    const listen = async (socket: string): Promise<Server> => {
      mkdirSync(path.dirname(socket), { recursive: true });
      const srv = createServer((c) => void c.on("error", () => {}).end("hi"));
      await new Promise<void>((resolve) => srv.listen(socket, resolve));
      return srv;
    };
    const close = (srv: Server) => new Promise((resolve) => srv.close(resolve));

    /**
     * Start a confined job that waits for `work/go`, then connect()s to `socket`; `during` runs after the job
     * is up (the socket is created or replaced then), and the job is released afterwards.
     */
    async function connectLater(socket: string, env: NodeJS.ProcessEnv, expose: Group[] | undefined, during: () => Promise<void>): Promise<{ status: number | null; stdout: string }> {
      const go = path.join(work, "go");
      const ready = path.join(work, "ready");
      rmSync(go, { force: true });
      rmSync(ready, { force: true });
      const script = `const fs=require("fs");fs.writeFileSync(${JSON.stringify(ready)},"");const t=setInterval(()=>{if(!fs.existsSync(${JSON.stringify(go)}))return;clearInterval(t);${connectScript(socket)}},20)`;
      const launch = confineWorker({
        command: process.execPath, args: ["-e", script], env: { ...process.env, ...env }, cwd: work, scratchDir: path.join(root, "scratch-l"),
        writable: [work], readPaths: [work], keepUserState: false,
        ...(expose !== undefined ? { exposeHostSockets: expose } : {}),
      });
      const child = spawn(launch.command, launch.args, { env: launch.env, cwd: work, stdio: ["ignore", "pipe", "ignore", "pipe"] });
      let stdout = "";
      child.stdout!.on("data", (c: Buffer) => (stdout += c.toString()));
      const done = new Promise<number | null>((resolve) => child.on("close", resolve));
      for (let i = 0; i < 500 && !existsSync(ready); i++) await new Promise((r) => setTimeout(r, 20));
      expect(existsSync(ready)).toBe(true);
      await during();
      writeFileSync(go, "");
      const status = await done;
      return { status, stdout: stdout.trim() };
    }

    it("cannot connect to a gpg-agent-like socket in $XDG_RUNTIME_DIR/gnupg, unless the agents group is exposed", async () => {
      const runtime = path.join(root, "rt-gpg");
      const sock = path.join(runtime, "gnupg", "S.gpg-agent");
      const srv = await listen(sock);
      try {
        const env = { XDG_RUNTIME_DIR: runtime };
        expect((await connectUnder(sock, env)).status).toBe(3);
        expect((await connectUnder(sock, env, ["docker", "hub", "bus"])).status).toBe(3);
        expect(await connectUnder(sock, env, ["agents"])).toEqual({ status: 0, stdout: "connected" });
      } finally {
        await close(srv);
      }
    });

    it("cannot connect to a gpg-agent socket in a GNUPGHOME or the home's .gnupg, and loses SSH_AUTH_SOCK from the job's environment", async () => {
      const home = path.join(root, "home-gpg");
      const sock = path.join(home, ".gnupg", "S.gpg-agent.ssh");
      const srv = await listen(sock);
      const agent = path.join(root, "ssh-agent.sock");
      const agentSrv = await listen(agent);
      try {
        // A home under /tmp is not hidden, so the socket is reachable unless it is masked.
        const env = { HOME: home, SSH_AUTH_SOCK: agent };
        expect((await connectUnder(sock, env)).status).toBe(3);
        expect((await connectUnder(agent, env)).status).toBe(3);
        expect(await connectUnder(sock, env, ["agents"])).toEqual({ status: 0, stdout: "connected" });
        expect(await connectUnder(agent, env, ["agents"])).toEqual({ status: 0, stdout: "connected" });
        const launch = (expose?: Group[]) => confineWorker({ command: "true", args: [], env: { SSH_AUTH_SOCK: agent, GPG_AGENT_INFO: "x" }, cwd: work, scratchDir: path.join(root, "scratch-env"), writable: [work], keepUserState: false, ...(expose ? { exposeHostSockets: expose } : {}) }).env;
        expect(launch().SSH_AUTH_SOCK).toBeUndefined();
        expect(launch(["docker"]).SSH_AUTH_SOCK).toBeUndefined();
        expect(launch(["agents"]).SSH_AUTH_SOCK).toBe(agent);
      } finally {
        await close(srv);
        await close(agentSrv);
      }
    });

    it("cannot connect to a socket created in a masked directory after the job started, or replaced there, and can with the opt-out", async () => {
      const runtime = path.join(root, "rt-late");
      const dir = path.join(runtime, "gnupg");
      const sock = path.join(dir, "S.gpg-agent");
      mkdirSync(dir, { recursive: true });
      const env = { XDG_RUNTIME_DIR: runtime };
      for (const expose of [undefined, ["agents"] as Group[]]) {
        // Created later: the directory exists and is empty when the job starts.
        let late: Server | undefined;
        const created = await connectLater(sock, env, expose, async () => { late = await listen(sock); });
        await close(late!);
        rmSync(sock, { force: true });
        expect(created.status).toBe(expose === undefined ? 3 : 0);
        // Replaced: a socket exists at start, then is unlinked and re-created.
        let first = await listen(sock);
        let second: Server | undefined;
        const replaced = await connectLater(sock, env, expose, async () => {
          await close(first);
          rmSync(sock, { force: true });
          second = await listen(sock);
        });
        await close(second!);
        rmSync(sock, { force: true });
        expect(replaced.status).toBe(expose === undefined ? 3 : 0);
        first = undefined as never;
      }
    });

    it("hides a hub socket created later in the runtime directory's graphloom directory", async () => {
      const runtime = path.join(root, "rt-hub");
      const sock = path.join(runtime, "graphloom", "hub.sock");
      mkdirSync(path.dirname(sock), { recursive: true });
      let late: Server | undefined;
      const env = { XDG_RUNTIME_DIR: runtime };
      const denied = await connectLater(sock, env, undefined, async () => { late = await listen(sock); });
      await close(late!);
      rmSync(sock, { force: true });
      expect(denied.status).toBe(3);
      const exposed = await connectLater(sock, env, ["hub"], async () => { late = await listen(sock); });
      await close(late!);
      expect(exposed).toEqual({ status: 0, stdout: "connected" });
    });

    it("leaves a socket directory the job's own writable path holds reachable by file masks only, and a directory it does not touch hidden whole", async () => {
      const runtime = path.join(root, "rt-keep");
      const dir = path.join(runtime, "gnupg");
      const sock = path.join(dir, "S.gpg-agent");
      const srv = await listen(sock);
      try {
        const launch = confineWorker({
          command: "true", args: [], env: { XDG_RUNTIME_DIR: runtime }, cwd: work, scratchDir: path.join(root, "scratch-k"),
          writable: [work, dir], keepUserState: false, hostSocketPaths: hostSocketPaths([{ XDG_RUNTIME_DIR: runtime }], 0),
        });
        expect(launch.args.join(" ")).not.toContain(`--tmpfs ${dir}`);
        expect(maskedPaths(launch.args)).toContain(sock);
        const plain = confineWorker({ command: "true", args: [], env: { XDG_RUNTIME_DIR: runtime }, cwd: work, scratchDir: path.join(root, "scratch-k"), writable: [work], keepUserState: false });
        expect(plain.args).toEqual(expect.arrayContaining(["--tmpfs", dir, "--remount-ro", dir]));
      } finally {
        await close(srv);
      }
    });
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
    const version = (expose?: readonly Group[]) => {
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
