// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { access, appendFile, mkdir, readFile, realpath, rmdir, statfs, writeFile } from "node:fs/promises";
import path from "node:path";
import type { HubLaunch, HubProcessIdentity, HubSubmission } from "@graphloom/sdk";
import { HubClosingError, HubContainmentUnavailable, type HubContainedResult, type HubContainedSpec, type HubDriver, type HubExecutionObservation, type HubPrepared } from "./types.js";
import { formatBytes, parseMemoryEvents, readLaunchMemory, readLaunchPressure, validLaunchMemory, type HubLaunchMemory, type HubMemoryLimits } from "./memory.js";
import { connectLaunch, CONTROL_PROTOCOL, type LaunchChannel, type LaunchControlMessage } from "./control.js";
import { LAUNCHES_SLICE, killUnit, listLaunchUnits, probeSystemd, showUnit, startUnit, stopUnit } from "./unit.js";

export interface HubCommandSpec { executable: string; args: string[]; cwd?: string; env?: NodeJS.ProcessEnv; }
export interface HubGrantMessage {
  protocolVersion: 2;
  type: "grant";
  hubId: string;
  submissionId: string;
  runId: string;
  launchId: string;
  generation: number;
  automatic: boolean;
  continuationFingerprint?: string;
  command?: HubLaunch["command"];
}
export interface HubStopMessage { protocolVersion: 2; type: "stop"; reason: "pause" | "cancel" | "service-interruption"; commandId: string; }
type RuntimeObservation = Omit<HubExecutionObservation, "execution">;
export interface LinuxHubDriverOptions {
  /** A delegated cgroup v2 subtree, owned exclusively by this hub deployment: the hub's one-shot children run in it. */
  cgroupRoot: string;
  directory: string;
  command(launch: HubLaunch, submission: HubSubmission): Promise<HubCommandSpec>;
  observe(launch: HubLaunch, submission: HubSubmission): Promise<RuntimeObservation>;
  /** Verify run-labelled containers/external executors, not merely a controller PID. */
  cleanup(launch: HubLaunch, submission: HubSubmission, observed?: RuntimeObservation): Promise<RuntimeObservation>;
  onWake?(): void;
  /**
   * Each launch unit's `MemoryHigh` and `MemoryMax` (docs/design-run-hub.md §6.2), set as unit properties so the kernel
   * enforces them whether or not the hub is up, with `OOMPolicy=kill` so an OOM kills the launch's whole group.
   * Absent or both null: no limit.
   */
  memory?: HubMemoryLimits;
  /** The systemd slice each launch unit runs in (default `graphloom-launches.slice`); its limits bound the launches together (§6.2). */
  slice?: string;
  /** Where cgroup paths systemd reports are mounted; tests point it at a fixture. */
  cgroupMount?: string;
  /** How long a control connection is awaited (a launch that has just started is still binding its socket). */
  connectWaitMs?: number;
  /** See HubDriver.settleInput. */
  settleInput?: NonNullable<HubDriver["settleInput"]>;
  /** See HubDriver.settled. */
  settled?: NonNullable<HubDriver["settled"]>;
}
const CGROUP2_SUPER_MAGIC = 0x63677270;
const CGROUP_MOUNT = "/sys/fs/cgroup";

/**
 * Each launch is its own systemd user unit outside the hub's kill scope (docs/design-hub-run-separation.md), started behind
 * its control socket's grant gate. The hub's cgroup root now holds only its own short one-shot children.
 */
export function createLinuxHubDriver(options: LinuxHubDriverOptions): HubDriver {
  const root = path.resolve(options.cgroupRoot);
  const mount = options.cgroupMount ?? CGROUP_MOUNT;
  const limits = options.memory ?? { high: null, max: null };
  if (limits.high !== null && limits.max !== null && limits.high > limits.max) throw new Error("launch memory.high must not exceed memory.max");
  const limited = limits.high !== null || limits.max !== null;
  /** Control connections this hub process holds, by launch ID. */
  const channels = new Map<string, LaunchChannel>();
  /** Launches this process started: their unit is a launch it is mid-way through, not one found at start. */
  const started = new Set<string>();
  const attachErrors = new Map<string, string>();
  const cgroupDirectory = (launch: HubLaunch): string | undefined => launch.unit?.cgroup !== undefined ? path.join(mount, launch.unit.cgroup) : undefined;
  async function probe(context?: { lockPid: number }): Promise<void> {
    if (process.platform !== "linux") throw new Error("managed hub execution requires Linux cgroup v2");
    await probeSystemd();
    if (await realpath(root) !== root || Number((await statfs(root)).type) !== CGROUP2_SUPER_MAGIC) throw new Error("hub cgroupRoot must be a real delegated cgroup v2 directory");
    await access(path.join(root, "cgroup.procs"), constants.W_OK);
    const available = (await readFile(path.join(root, "cgroup.controllers"), "utf8")).trim().split(/\s+/);
    const leaf = path.join(root, "hub");
    await mkdir(leaf).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    await writeFile(path.join(leaf, "cgroup.procs"), String(process.pid));
    // The lifetime lock helper was born before delegation setup and belongs in the same leaf.
    if (context?.lockPid) await writeFile(path.join(leaf, "cgroup.procs"), String(context.lockPid));
    const enable = ["cpu", "memory"].filter((controller) => available.includes(controller));
    if (enable.length) {
      try { await writeFile(path.join(root, "cgroup.subtree_control"), enable.map((controller) => `+${controller}`).join(" ")); }
      catch (error) { throw new Error(`cannot enable delegated cgroup ${enable.join("/")} controllers; the hub needs its own empty delegated subtree: ${String(error)}`); }
    }
    const test = path.join(root, `probe-${process.pid}`);
    await mkdir(test);
    try {
      await access(path.join(test, "cgroup.procs"), constants.W_OK);
      await access(path.join(test, "cgroup.kill"), constants.W_OK);
      if (!/^populated 0$/m.test(await readFile(path.join(test, "cgroup.events"), "utf8"))) throw new Error("unexpected populated cgroup capability probe");
    } finally { await rmdir(test); }
  }
  /** Connects to the launch's control socket, retrying while a just-started launch binds it. */
  async function attach(launch: HubLaunch, waitMs: number): Promise<LaunchChannel> {
    const existing = channels.get(launch.id);
    if (existing !== undefined && !existing.closed) return existing;
    const unit = launch.unit;
    if (unit === undefined) throw new Error("the launch record has no control socket");
    const until = Date.now() + waitMs;
    for (;;) {
      try {
        let attached: LaunchChannel | undefined;
        const channel = await connectLaunch({
          socket: unit.socket, launchId: launch.id, secret: unit.secret,
          onMessage: () => options.onWake?.(),
          onClose: () => { if (attached !== undefined && channels.get(launch.id) === attached) channels.delete(launch.id); options.onWake?.(); },
        });
        attached = channel;
        channels.set(launch.id, channel);
        attachErrors.delete(launch.id);
        return channel;
      } catch (error) {
        const refused = /refused the connection/.test(String((error as Error).message));
        if (refused || Date.now() >= until) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }
  const mainAlive = async (launch: HubLaunch): Promise<boolean> => launch.identity !== undefined && await sameProcess(launch.identity);
  async function inspect(launch: HubLaunch, submission: HubSubmission): Promise<HubExecutionObservation> {
    try {
      const unit = launch.unit;
      if (unit === undefined) return { execution: "uncertain", ownerGone: false, externalStopped: false, reason: "the launch record names no systemd unit" };
      const state = await showUnit(unit.name);
      if (state.active) {
        // Only this exact invocation of this exact boot is the launch (§3.1): anything else is left alone and the slot held.
        const boot = launch.identity !== undefined ? (await currentBootId()) === launch.identity.bootId : true;
        if (!boot || (unit.invocationId !== undefined && state.invocationId !== unit.invocationId)) {
          return { execution: "uncertain", ownerGone: false, externalStopped: false, reason: `unit ${unit.name} is running but is not this launch's invocation (recorded ${unit.invocationId ?? "none"}, systemd reports ${state.invocationId ?? "none"}); it is left running and holds the slot until you cancel the submission` };
        }
      }
      let active = state.active;
      if (launch.phase !== "granted") {
        // A durable grant is the only permission for graph or external execution. A unit found running without one was
        // never granted (a grant needs a hub): it is stopped, and the submission requeued once it has ended.
        if (active) {
          if (!started.has(launch.id)) await stopUnit(unit.name);
          return { execution: "live", ownerGone: false, externalStopped: true };
        }
        channels.get(launch.id)?.close(); channels.delete(launch.id); started.delete(launch.id);
        return { execution: "drained", ownerGone: true, externalStopped: true };
      }
      let observed = await options.observe(launch, submission);
      if (active && observed.ownerGone && !await mainAlive(launch)) { await killUnit(unit.name).catch(() => undefined); active = (await showUnit(unit.name)).active; }
      if (!active && observed.ownerGone) observed = await options.cleanup(launch, submission, observed);
      if (active) {
        // Re-attach (§3.6): the control socket, the secret and a status. A launch that cannot be reached keeps its slot.
        // A launch still waiting for a grant has no controller owner yet, so it is attached whatever the owner claim says;
        // one whose run ended is only finishing, and an unreachable socket there is not a fault.
        try {
          const channel = await attach(launch, options.connectWaitMs ?? 2000);
          if (!channel.status.granted && !grantsInFlight.has(launch.id)) await send(channel, grantFrame(launch, submission));
        } catch (error) {
          if (!observed.ownerGone) {
            const why = String(error instanceof Error ? error.message : error).slice(0, 300);
            attachErrors.set(launch.id, why);
            return { ...observed, execution: "uncertain", reason: `launch ${launch.id} is running but cannot be re-attached: ${why}` };
          }
        }
      }
      if (active) {
        const directory = cgroupDirectory(launch);
        const pressure = directory !== undefined ? await readLaunchPressure(directory) : undefined;
        // The unit's cgroup goes with it: what it records about memory is kept beside the launch while it runs (§6.2).
        const memory = directory !== undefined ? await readLaunchMemory(directory) : undefined;
        if (memory !== undefined) await writeFile(memoryRecordPath(submission.id, launch.id), JSON.stringify(memory), { mode: 0o600 }).catch(() => undefined);
        return { ...observed, execution: "live", ...(pressure !== undefined ? { pressure } : {}) };
      }
      if (!observed.ownerGone || !observed.externalStopped) return { ...observed, execution: "uncertain", reason: observed.reason ?? "controller owner or external execution remains unverified" };
      const memory = await readMemoryRecord(memoryRecordPath(submission.id, launch.id));
      channels.get(launch.id)?.close(); channels.delete(launch.id); started.delete(launch.id); attachErrors.delete(launch.id);
      return { ...observed, execution: "drained", ...(memory !== undefined ? { memory } : {}) };
    } catch (error) { return { execution: "uncertain", ownerGone: false, externalStopped: false, reason: String(error instanceof Error ? error.message : error).slice(0, 1024) }; }
  }
  const memoryRecordPath = (submissionId: string, launchId: string): string => path.join(options.directory, "submissions", submissionId, "launches", `${launchId}.memory.json`);
  const grantsInFlight = new Set<string>();
  /** Contained one-shot children still running, so closing the driver can kill them. */
  const contained = new Set<{ directory: string; child: ChildProcess; interrupt: () => void }>();
  /** Set by `close`, for good: no contained child is started any more. */
  let closing = false;
  async function runContained(spec: HubContainedSpec): Promise<HubContainedResult> {
    if (!path.isAbsolute(spec.executable) || spec.args.some((arg) => typeof arg !== "string" || arg.includes("\0"))) throw new Error("a contained child needs a fixed absolute executable and valid argv");
    if (!/^[^\r\n\0]{1,256}$/.test(spec.startLine)) throw new Error("a contained child's start line must be one line");
    if (![spec.timeoutMs, spec.maxStdoutBytes, spec.maxStderrBytes].every((n) => Number.isSafeInteger(n) && n > 0)) throw new Error("a contained child needs a positive timeout and output bounds");
    if (closing) throw new HubClosingError("the hub is closing: the contained child was not started");
    const directory = path.join(root, `e-${randomUUID()}`);
    const killGroup = async () => { await writeFile(path.join(directory, "cgroup.kill"), "1").catch(() => undefined); };
    // Containment first: no child exists until its cgroup does, with its limits in place and its control files writable.
    try {
      await mkdir(directory);
      await access(path.join(directory, "cgroup.procs"), constants.W_OK);
      await access(path.join(directory, "cgroup.kill"), constants.W_OK);
      await applyMemoryLimits(directory, { high: null, max: spec.memoryMax }, spec.memoryMax !== null);
    } catch (error) {
      await rmdir(directory).catch(() => undefined);
      throw new HubContainmentUnavailable(`cannot create a cgroup under ${root}: ${String(error instanceof Error ? error.message : error).slice(0, 512)}`);
    }
    // Asked again with nothing awaited before the child is in `contained`: `close` either sees the child or stops it here.
    if (closing) { await rmdir(directory).catch(() => undefined); throw new HubClosingError("the hub is closing: the contained child was not started"); }
    const child = spawn(spec.executable, spec.args, { cwd: spec.cwd, env: spec.env, stdio: ["pipe", "pipe", "pipe"], detached: false });
    let stdout: Buffer[] = [];
    let stdoutBytes = 0;
    let stderr = Buffer.alloc(0);
    let outputTooLarge = false;
    let timedOut = false;
    /** `close` is what kills this child: it was still running, and nothing else had stopped it. */
    let interrupted = false;
    const entry = { directory, child, interrupt: () => { if (!timedOut && !outputTooLarge && child.exitCode === null && child.signalCode === null) interrupted = true; } };
    contained.add(entry);
    // After a kill the child must end within 10 s; past that the run is given up on (the cgroup stays, and the caller is told).
    let giveUp = () => {};
    const gaveUp = new Promise<undefined>((resolve) => { giveUp = () => { setTimeout(() => resolve(undefined), 10_000).unref(); }; });
    const stop = () => { giveUp(); void killGroup(); child.kill("SIGKILL"); };
    child.stdout.on("data", (chunk: Buffer) => {
      if (outputTooLarge) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > spec.maxStdoutBytes) { outputTooLarge = true; stdout = []; stop(); return; }
      stdout.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => { stderr = Buffer.concat([stderr, chunk]); if (stderr.length > spec.maxStderrBytes) stderr = stderr.subarray(stderr.length - spec.maxStderrBytes); });
    child.stdin.on("error", () => { /* The child exited before it read its start line: its exit says why. */ });
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => child.once("close", (code, signal) => resolve({ code, signal })));
    // The group is swept the moment the child exits: a grandchild holding the pipes open must not outlive it.
    child.once("exit", () => { void killGroup(); });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      try {
        await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
        if (!child.pid) throw new Error("the child has no PID");
        const pid = String(child.pid);
        // Moved before it is told to start: it is blocked on its stdin, so no work of its has run outside the cgroup.
        await writeFile(path.join(directory, "cgroup.procs"), pid);
        if (!(await readFile(path.join(directory, "cgroup.procs"), "utf8")).trim().split(/\s+/).includes(pid)) throw new Error("the child did not enter its cgroup");
      } catch (error) {
        stop();
        await closed.catch(() => undefined);
        await rmdir(directory).catch(() => undefined);
        if (interrupted) throw new HubClosingError("the hub is closing: it killed the contained child");
        throw new HubContainmentUnavailable(`the child could not be put in its cgroup: ${String(error instanceof Error ? error.message : error).slice(0, 512)}`);
      }
      timer = setTimeout(() => { timedOut = true; stop(); }, spec.timeoutMs);
      child.stdin.end(`${spec.startLine}\n`);
      const ended = await Promise.race([closed, gaveUp]);
      if (ended === undefined) throw new Error("the contained child did not end after its cgroup was killed");
      // Verified before the cgroup is removed: nothing of it may still run.
      await killGroup();
      for (let attempt = 0; attempt < 500; attempt++) {
        if (!await populatedAt(directory)) break;
        if (attempt === 499) throw new Error(`the contained child's cgroup ${directory} is still populated after cgroup.kill; it was left in place`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const events = await readFile(path.join(directory, "memory.events"), "utf8").then(parseMemoryEvents, () => undefined);
      await rmdir(directory).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
      const oomKilled = events !== undefined && (events.oomKill > 0 || events.oomGroupKill > 0);
      // A child that still ended by itself, or was out of memory first, is reported as it ended.
      if (interrupted && ended.signal !== null && !oomKilled) throw new HubClosingError("the hub is closing: it killed the contained child");
      return {
        exitCode: ended.code, signal: ended.signal, stdout: outputTooLarge ? "" : Buffer.concat(stdout).toString("utf8"), stderrTail: stderr.toString("utf8"),
        timedOut, outputTooLarge, oomKilled,
      };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      contained.delete(entry);
    }
  }
  return {
    probe,
    runContained,
    ...(options.settleInput ? { settleInput: options.settleInput } : {}),
    ...(options.settled ? { settled: options.settled } : {}),
    async reconcile(hubId, items) {
      // §3.5: the hub's own records are the authority; systemd's list is the cross-check. A unit this hub started that has
      // no record, or whose record never reached a grant, never loaded graph code: it is stopped, and its submission requeued.
      const known = new Map(items.filter((item) => item.launch.unit !== undefined).map((item) => [item.launch.unit!.name, item.launch]));
      for (const name of await listLaunchUnits(hubId)) {
        const launch = known.get(name);
        if (launch === undefined || launch.phase !== "granted") await stopUnit(name);
      }
    },
    async prepare(launch, submission) {
      const unit = launch.unit;
      if (unit === undefined) throw new Error("a launch needs its unit record before it starts");
      if (Buffer.byteLength(unit.socket) > 104) throw new Error(`the launch control socket path exceeds the 104-byte Unix socket limit (${unit.socket}); use a shorter hub directory`);
      const command = await options.command(launch, submission);
      if (!path.isAbsolute(command.executable) || command.args.some((arg) => typeof arg !== "string" || arg.includes("\0"))) throw new Error("managed launch requires a fixed absolute executable and valid argv");
      const logDirectory = path.join(options.directory, "submissions", submission.id, "logs");
      await mkdir(logDirectory, { recursive: true, mode: 0o700 });
      const stdout = path.join(logDirectory, `${launch.id}.stdout.log`);
      const stderr = path.join(logDirectory, `${launch.id}.stderr.log`);
      // Created private before the unit appends to them.
      for (const file of [stdout, stderr]) await writeFile(file, "", { flag: "wx", mode: 0o600 });
      started.add(launch.id);
      try {
        await startUnit({
          unit: unit.name, executable: command.executable, args: command.args, ...(command.cwd !== undefined ? { cwd: command.cwd } : {}),
          env: { ...(command.env ?? process.env), GRAPHLOOM_LAUNCH_ID: launch.id },
          memoryHigh: limits.high, memoryMax: limits.max, stdout, stderr, slice: options.slice ?? LAUNCHES_SLICE,
        });
        const state = await showUnit(unit.name);
        if (!state.active || state.invocationId === undefined || state.mainPid === undefined) throw new Error(`unit ${unit.name} did not start (${state.activeState})`);
        const identity = await processIdentity(state.mainPid);
        return { ...identity, unit: { invocationId: state.invocationId, ...(state.controlGroup !== undefined ? { cgroup: state.controlGroup } : {}) } } satisfies HubPrepared;
      } catch (error) {
        // A unit that may have started is stopped: nothing was granted, so nothing of the run exists.
        await stopUnit(unit.name).catch(() => undefined);
        throw error;
      }
    },
    async grant(launch, submission) {
      if (launch.phase !== "granted" || !launch.identity || !await sameProcess(launch.identity)) throw new Error("bootstrap identity or durable grant is not current");
      grantsInFlight.add(launch.id);
      try {
        const channel = await attach(launch, options.connectWaitMs ?? 10_000);
        if (!channel.status.granted) await send(channel, grantFrame(launch, submission));
      } finally { grantsInFlight.delete(launch.id); }
    },
    inspect,
    async stop(launch, _submission, reason, commandId) {
      // The channel is the fast path. With no hub connected the launch reads the durable stop request from scheduler.json itself.
      const channel = await attach(launch, 0).catch(() => undefined);
      if (channel !== undefined) await send(channel, { protocolVersion: CONTROL_PROTOCOL, type: "stop", reason, commandId } satisfies HubStopMessage);
    },
    async kill(launch, submission) {
      const unit = launch.unit;
      if (unit !== undefined) { await killUnit(unit.name); await stopUnit(unit.name); }
      await options.cleanup(launch, submission);
    },
    async appendLog(launch, submission, line) {
      const file = path.join(options.directory, "submissions", submission.id, "logs", `${launch.id}.stderr.log`);
      await appendFile(file, `${line.replace(/[\r\n]+/g, " ").slice(0, 2048)}\n`, { mode: 0o600 });
    },
    async close() {
      // Closing the hub never touches a launch: only its connections and its own one-shot children go.
      for (const channel of channels.values()) channel.close();
      channels.clear();
      closing = true;
      // Each child is marked and killed in one step, nothing awaited between: no other end can fall in between and pass for this one.
      for (const { child, interrupt } of contained) { interrupt(); child.kill("SIGKILL"); }
      for (const { directory } of contained) await writeFile(path.join(directory, "cgroup.kill"), "1").catch(() => undefined);
    },
  };
}
async function populatedAt(directory: string): Promise<boolean> {
  try {
    const value = await readFile(path.join(directory, "cgroup.events"), "utf8");
    const match = /^populated ([01])$/m.exec(value);
    if (!match) throw new Error("cgroup populated state is unavailable");
    return match[1] === "1";
  } catch (error) {
    // The kernel refuses rmdir of a populated cgroup; after reboot it is absent.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
function grantFrame(launch: HubLaunch, submission: HubSubmission): HubGrantMessage {
  return {
    protocolVersion: CONTROL_PROTOCOL, type: "grant", hubId: submission.hubId, submissionId: submission.id, runId: submission.runId,
    launchId: launch.id, generation: launch.generation, automatic: launch.automatic,
    ...(launch.continuationFingerprint ? { continuationFingerprint: launch.continuationFingerprint } : {}),
    ...(launch.command ? { command: launch.command } : {}),
  };
}
async function send(channel: LaunchChannel, frame: HubGrantMessage | HubStopMessage): Promise<void> { await channel.send(frame as unknown as Record<string, unknown>); }
async function currentBootId(): Promise<string> { return (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim(); }
/**
 * Writes a launch cgroup's memory limits and `memory.oom.group=1`: an OOM inside the launch
 * (at its own limit, or a global one choosing one of its processes) kills its whole group,
 * never one process of it. Without configured limits a missing memory controller is fine.
 */
async function applyMemoryLimits(directory: string, limits: HubMemoryLimits, required: boolean): Promise<void> {
  const write = async (file: string, value: string) => {
    try { await writeFile(path.join(directory, file), value); }
    catch (error) {
      if (!required && (error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new Error(`cannot set the launch cgroup's ${file} to ${value}: ${String(error instanceof Error ? error.message : error)}`);
    }
  };
  await write("memory.max", limits.max === null ? "max" : String(limits.max));
  await write("memory.high", limits.high === null ? "max" : String(limits.high));
  await write("memory.oom.group", "1");
}
async function readMemoryRecord(file: string): Promise<HubLaunchMemory | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(file, "utf8"));
    return validLaunchMemory(value) ? value : undefined;
  } catch { return undefined; }
}
async function processIdentity(pid: number): Promise<HubProcessIdentity> {
  const [bootId, stat] = await Promise.all([readFile("/proc/sys/kernel/random/boot_id", "utf8"), readFile(`/proc/${pid}/stat`, "utf8")]);
  // comm may contain spaces and parentheses; fields after the last ')' start at field 3.
  const startTime = stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/)[19];
  if (!startTime || !/^\d+$/.test(startTime)) throw new Error("Linux process start identity unavailable");
  return { bootId: bootId.trim(), pid, startTime };
}
async function sameProcess(identity: HubProcessIdentity): Promise<boolean> {
  try { const current = await processIdentity(identity.pid); return current.bootId === identity.bootId && current.startTime === identity.startTime; }
  catch (error) { if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return false; throw error; }
}

/** A launch's cgroup directory: the unit's own, as systemd reported it when the launch started. */
export function launchCgroup(launch: HubLaunch, mount = CGROUP_MOUNT): string | undefined {
  return launch.unit?.cgroup !== undefined ? path.join(mount, launch.unit.cgroup) : undefined;
}
