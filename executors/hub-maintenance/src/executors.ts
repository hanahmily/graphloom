// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The hub maintenance executors: a small set of typed, fixed operations on the
 * host a hub runs on. None takes a command, a path or a query. Seven read one
 * thing and report it bounded; three WRITE (`hub-archive`, `hub-purge`,
 * `docker-remove`), and each of those re-verifies every item against the hub
 * or Docker at the moment of the write, refuses per item with a reason, and is
 * idempotent on retry: the plan is advice, the executor is the authority.
 *
 * A problem with the host (no Docker, a stopped daemon, a hub that does not
 * answer) is a finding the graph reports, returned as an `ok` result that says
 * so. Only an input the schema refuses, or a fault in this package, is `failed`.
 */
import { execFile } from "node:child_process";
import { lstat, readdir, statfs } from "node:fs/promises";
import path from "node:path";
import { defineExecutor, jsonSchemaProblem, type ExecutorContext, type ExecutorDefinition, type ExecutorInputShape } from "@graphloom/sdk";
import { DEFAULT_HUB_REQUEST_TIMEOUT_MS, hubCall, type HubCall, type HubReply } from "./hub-socket.js";
import { HUB_SOCKET_ENV, HUB_STATE_ENV } from "./package.js";

export const HUB_MAINTENANCE_EXECUTOR_VERSION = "1";

/** The most bytes of evidence one result carries. */
export const MAX_PAYLOAD_BYTES = 16 * 1024;
/** Room kept for the `truncated` counts and the envelope around a payload. */
const RESERVED_BYTES = 512;
const MAX_FINDING_CHARS = 300;
const MAX_WARNINGS = 20;
const MAX_INVENTORY_LIMIT = 500;
const DEFAULT_INVENTORY_LIMIT = 100;
/** The most rows the hub returns for one list query (HUB_LIST_LIMIT_MAX in apps/graphloom/src/hub-history.ts). */
const HUB_LIST_WINDOW = 10_000;
const MAX_PURGE_PREVIEW_IDS = 20;
const MAX_RECORD_DATA_BYTES = 12_000;
const MAX_RECORD_DEPTH = 8;
/** Longest wait for one `docker` call, and what it may print. */
const DOCKER_TIMEOUT_MS = 20_000;
const DOCKER_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const PURGE_PREVIEW_REQUEST_TIMEOUT_MS = 60_000;
/** Longest wait for the measure of the run directories and of a sample of the worktrees, which stop there with what they have. */
const RUN_FILES_TIMEOUT_MS = 15_000;
const WORKTREES_TIMEOUT_MS = 10_000;
const MEASURE_TIMEOUT_MS = 30_000;
const MAX_WORKTREE_SAMPLE = 100;
const MAX_REFUSAL_REASONS = 5;
const MAX_REFUSAL_REASON_CHARS = 120;
/** The runner's labels on every container it starts (packages/runner/src/sandbox-docker.ts). */
const RUN_LABEL = "graphloom.run";
const OPERATION_LABEL = "graphloom.op";
const TERMINAL_STATES = ["succeeded", "failed", "canceled"] as const;

type Payload = Record<string, unknown>;

type JobOutput = {
  status: "ok" | "failed";
  summary: string;
  evidence?: { kind: "other"; payload: { hubMaintenance: Payload } }[];
};

// ---------------------------------------------------------------------------
// Results

function ok(operation: string, summary: string, fields: Payload): JobOutput {
  return {
    status: "ok",
    summary: clip(summary, MAX_FINDING_CHARS),
    evidence: [{ kind: "other", payload: { hubMaintenance: { operation, ...fields } } }],
  };
}

function failed(summary: string): JobOutput {
  return { status: "failed", summary: clip(summary, 1000) };
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

const bytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

/** What a bounded list left out. */
interface Cut {
  total: number;
  shown: number;
  omitted: number;
}

/**
 * `base` plus each named list cut to what fits in 16 KiB together, keeping each
 * list's first items (a caller sorts what it wants kept first). Space not used
 * by a short list goes to the longer ones; every cut list is counted under
 * `truncated`, so a graph never mistakes a short list for the whole.
 */
function fitLists(base: Payload, lists: Record<string, unknown[]>): Payload {
  const names = Object.keys(lists);
  let remaining = MAX_PAYLOAD_BYTES - RESERVED_BYTES - bytesOf({ hubMaintenance: { ...base, ...Object.fromEntries(names.map((n) => [n, []])) } });
  const sizes = new Map(names.map((name) => [name, lists[name]!.map((item) => bytesOf(item) + 1)]));
  const total = (name: string): number => sizes.get(name)!.reduce((a, b) => a + b, 0);
  const shown: Record<string, number> = {};
  const ascending = [...names].sort((a, b) => total(a) - total(b));
  for (const [i, name] of ascending.entries()) {
    const share = Math.max(0, remaining) / (ascending.length - i);
    let used = 0;
    let count = 0;
    for (const size of sizes.get(name)!) {
      if (used + size > share) break;
      used += size;
      count += 1;
    }
    shown[name] = count;
    remaining -= used;
  }
  const truncated: Record<string, Cut> = {};
  const out: Payload = { ...base };
  for (const name of names) {
    out[name] = lists[name]!.slice(0, shown[name]);
    const all = lists[name]!.length;
    if (shown[name]! < all) truncated[name] = { total: all, shown: shown[name]!, omitted: all - shown[name]! };
  }
  if (Object.keys(truncated).length > 0) out["truncated"] = truncated;
  return out;
}

// ---------------------------------------------------------------------------
// Input schemas: every property named, unknown ones refused

interface Shape {
  inputShape: ExecutorInputShape;
  inputProblem: (value: unknown) => string | undefined;
}

function strictShape(properties: Record<string, unknown>, required: string[], example: unknown, extra?: (value: Record<string, unknown>) => string | undefined): Shape {
  const schema = { type: "object", additionalProperties: false, required, properties };
  return {
    inputShape: { schema, example },
    inputProblem(value) {
      const problem = jsonSchemaProblem(schema, value);
      if (problem !== undefined) return problem;
      const record = value as Record<string, unknown>;
      for (const key of Object.keys(record)) if (!(key in properties)) return `${key}: unknown property`;
      return extra?.(record);
    },
  };
}

const NO_INPUT = strictShape({}, [], {});
const SAFE_ID = "^[A-Za-z0-9._-]{1,128}$";

function jsonProblem(value: unknown, depth = 0): string | undefined {
  if (depth > MAX_RECORD_DEPTH) return `data is nested too deep (more than ${MAX_RECORD_DEPTH} levels)`;
  if (value === null || typeof value === "string" || typeof value === "boolean") return undefined;
  if (typeof value === "number") return Number.isFinite(value) ? undefined : "data holds a number that is not finite";
  if (Array.isArray(value)) {
    for (const item of value) {
      const problem = jsonProblem(item, depth + 1);
      if (problem !== undefined) return problem;
    }
    return undefined;
  }
  if (typeof value === "object") {
    for (const item of Object.values(value as Record<string, unknown>)) {
      const problem = jsonProblem(item, depth + 1);
      if (problem !== undefined) return problem;
    }
    return undefined;
  }
  return "data must be JSON";
}

/** The executor for one operation: its input is checked by `shape` before `run`, and again here for a caller that skipped the host. */
function operation<TInput>(
  name: string,
  shape: Shape,
  summaryOfShape: string,
  run: (input: TInput, ctx: ExecutorContext) => Promise<JobOutput>,
  effect: "read" | "write" = "read",
): ExecutorDefinition<TInput, JobOutput> {
  return defineExecutor<TInput, JobOutput>({
    id: `graphloom.hub-maintenance/${name}`,
    version: HUB_MAINTENANCE_EXECUTOR_VERSION,
    effect,
    capabilities: ["host:hub", "host:docker"],
    inputShape: shape.inputShape,
    inputProblem: shape.inputProblem,
    inputSchema: (value): value is TInput => shape.inputProblem(value) === undefined,
    async execute(input, ctx) {
      const problem = shape.inputProblem(input);
      if (problem !== undefined) return failed(`${name}: input failed schema validation: ${problem}`);
      try {
        return await run(input, ctx);
      } catch (error) {
        return failed(`${name} (${summaryOfShape}) failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  });
}

// ---------------------------------------------------------------------------
// The host: hub socket, state directory, docker

/** How long one wait may last: the host's wall clock for the job (less a margin), at most `ceiling`. */
function waitMs(ctx: ExecutorContext, ceiling: number): number {
  return ctx.timeoutMs === undefined ? ceiling : Math.max(100, Math.min(ceiling, Math.floor(ctx.timeoutMs * 0.75)));
}

const observedAt = (): string => new Date().toISOString();

function environmentValue(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value === "" ? undefined : value;
}

type HubFinding = { reachable: boolean; problem: string };

/** The hub socket named by the environment, or the finding that says there is none. */
function hubSocket(): { socket: string } | { finding: HubFinding } {
  const socket = environmentValue(HUB_SOCKET_ENV);
  return socket === undefined
    ? { finding: { reachable: false, problem: `${HUB_SOCKET_ENV} is not set: this run was not launched by a hub` } }
    : { socket };
}

function finding(reply: Extract<HubReply, { ok: false }>): HubFinding {
  return { reachable: reply.reachable, problem: reply.problem };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const stringOf = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const numberOf = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

type DockerResult = { ok: true; stdout: string } | { ok: false; cli: boolean; problem: string; timedOut?: true };

/** `docker args`, SIGKILLed once its wait is over: `wait` (ms), else the host's wall clock for the job, at most DOCKER_TIMEOUT_MS. */
function runDocker(args: string[], ctx: ExecutorContext, wait?: number): Promise<DockerResult> {
  const limit = wait ?? waitMs(ctx, DOCKER_TIMEOUT_MS);
  return new Promise((resolve) => {
    execFile(
      "docker",
      args,
      { timeout: limit, killSignal: "SIGKILL", maxBuffer: DOCKER_MAX_OUTPUT_BYTES, encoding: "utf8", env: process.env, ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}) },
      (error, stdout, stderr) => {
        if (error === null) return resolve({ ok: true, stdout });
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return resolve({ ok: false, cli: false, problem: "docker not found on PATH" });
        if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return resolve({ ok: false, cli: true, problem: `docker printed more than ${DOCKER_MAX_OUTPUT_BYTES} bytes` });
        if ((error as { killed?: boolean }).killed === true) return resolve({ ok: false, cli: true, timedOut: true, problem: `docker timed out after ${limit} ms` });
        const said = (stderr.trim() || stdout.trim() || error.message).split("\n")[0]!;
        resolve({ ok: false, cli: true, problem: clip(said, MAX_FINDING_CHARS) });
      },
    );
  });
}

/**
 * `GET /v1/submissions?archived=true&...` with what the hub says about the archived submissions not purged yet (`unpurged`).
 * A hub older than that question answers 400 and is asked again without it: `unpurged` is then absent, as from any older hub.
 */
async function archivedList(query: URLSearchParams, call: Omit<HubCall, "method" | "route">): Promise<HubReply> {
  const asked = new URLSearchParams(query);
  asked.set("unpurged", "true");
  const reply = await hubCall({ ...call, method: "GET", route: `/v1/submissions?${asked}` });
  if (reply.ok || reply.status !== 400 || !/unknown list parameter: unpurged/.test(reply.problem)) return reply;
  return hubCall({ ...call, method: "GET", route: `/v1/submissions?${query}` });
}

interface Unpurged { total: number; refused: Map<string, string>; unindexed: { id: string; runId: string; archivedBy: string }[] }

/** The hub's `unpurged` answer, or undefined from a hub that gives none. */
function unpurgedOf(body: Record<string, unknown>): Unpurged | undefined {
  const unpurged = body["unpurged"];
  if (!isRecord(unpurged) || numberOf(unpurged["total"]) === undefined || !Array.isArray(unpurged["refused"]) || !Array.isArray(unpurged["unindexed"])) return undefined;
  return {
    total: unpurged["total"] as number,
    refused: new Map(unpurged["refused"].flatMap((item) => (isRecord(item) && typeof item["id"] === "string" ? [[item["id"], stringOf(item["reason"]) ?? "no reason given"] as const] : []))),
    unindexed: unpurged["unindexed"].flatMap((item) =>
      isRecord(item) && typeof item["id"] === "string" && typeof item["runId"] === "string" && typeof item["archivedBy"] === "string" && Number.isFinite(Date.parse(item["archivedBy"]))
        ? [{ id: item["id"], runId: item["runId"], archivedBy: item["archivedBy"] }] : []),
  };
}

/** Why the hub refused them: each reason with how many it holds for, the most frequent first. */
function refusalReasons(refused: Map<string, string>): { reason: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const reason of refused.values()) counts.set(clip(reason, MAX_REFUSAL_REASON_CHARS), (counts.get(clip(reason, MAX_REFUSAL_REASON_CHARS)) ?? 0) + 1);
  return [...counts].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count || (a.reason < b.reason ? -1 : 1)).slice(0, MAX_REFUSAL_REASONS);
}

// ---------------------------------------------------------------------------
// hub-health

const hubHealth = operation<Record<string, never>>("hub-health", NO_INPUT, "GET /v1/health", async (_input, ctx) => {
  const target = hubSocket();
  if ("finding" in target) return ok("hub-health", `hub health: ${target.finding.problem}`, { observedAt: observedAt(), hub: target.finding });
  const reply = await hubCall({ socket: target.socket, method: "GET", route: "/v1/health", timeoutMs: waitMs(ctx, DEFAULT_HUB_REQUEST_TIMEOUT_MS), ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}) });
  if (!reply.ok) return ok("hub-health", `hub health: ${reply.problem}`, { observedAt: observedAt(), hub: finding(reply) });
  if (!isRecord(reply.body) || typeof reply.body["hubId"] !== "string") {
    return ok("hub-health", "hub health: the hub's reply has an unexpected shape", { observedAt: observedAt(), hub: { reachable: true, problem: "hub health reply has an unexpected shape (no hubId)" } });
  }
  const hub = summarizeHealth(reply.body);
  const counts = isRecord(hub["counts"]) ? Object.entries(hub["counts"]).map(([state, n]) => `${n} ${state}`).join(", ") : "no counts";
  return ok("hub-health", `hub reachable: ${counts}; ${String(hub["occupiedSlots"] ?? "?")}/${String(hub["maxConcurrentRuns"] ?? "?")} slots in use`, { observedAt: observedAt(), hub });
});

function numberMap(value: unknown): Record<string, number> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, number> = {};
  for (const [key, n] of Object.entries(value)) if (numberOf(n) !== undefined) out[clip(key, 40)] = n as number;
  return out;
}

/** A number, null (no limit), or nothing: the shapes a memory figure takes. */
const figure = (value: unknown): number | null | undefined => (value === null ? null : numberOf(value));

function pick(source: Record<string, unknown>, keys: string[], convert: (v: unknown) => unknown): Payload {
  const out: Payload = {};
  for (const key of keys) {
    const value = convert(source[key]);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** The hub's status without its submissions: counts, slots, memory, and what it warns about. */
function summarizeHealth(body: Record<string, unknown>): Payload {
  const hub: Payload = { reachable: true };
  for (const key of ["hubId", "version"]) if (typeof body[key] === "string") hub[key] = clip(body[key] as string, 100);
  for (const key of ["maxConcurrentRuns", "occupiedSlots", "archivedEntries"]) if (numberOf(body[key]) !== undefined) hub[key] = body[key];
  for (const key of ["counts", "rehearsalCounts"]) {
    const counts = numberMap(body[key]);
    if (counts !== undefined) hub[key] = counts;
  }
  if (typeof body["closing"] === "boolean") hub["closing"] = body["closing"];
  const errors = pick(body, ["fault", "launchesHeld", "archiveIndexError", "monitoringError", "retentionError"], (v) => (typeof v === "string" ? clip(v, MAX_FINDING_CHARS) : undefined));
  if (isRecord(body["restart"]) && typeof body["restart"]["reason"] === "string") errors["restartRequested"] = clip(body["restart"]["reason"], MAX_FINDING_CHARS);
  if (Object.keys(errors).length > 0) hub["errors"] = errors;

  const environment = isRecord(body["environment"]) ? body["environment"] : {};
  const memory = isRecord(body["memory"]) ? body["memory"] : undefined;
  const warnings: string[] = [];
  for (const source of [environment["warnings"], memory?.["warnings"]]) {
    if (Array.isArray(source)) for (const warning of source) if (typeof warning === "string") warnings.push(clip(warning, MAX_FINDING_CHARS));
  }
  if (typeof environment["error"] === "string") warnings.push(clip(`environment: ${environment["error"]}`, MAX_FINDING_CHARS));
  hub["warnings"] = warnings.slice(0, MAX_WARNINGS);
  if (warnings.length > MAX_WARNINGS) hub["truncated"] = { warnings: { total: warnings.length, shown: MAX_WARNINGS, omitted: warnings.length - MAX_WARNINGS } satisfies Cut };

  if (memory !== undefined) {
    const summary: Payload = {};
    if (isRecord(memory["service"])) {
      summary["service"] = { ...pick(memory["service"], ["high", "max", "current", "peak"], figure), ...(typeof memory["service"]["error"] === "string" ? { error: clip(memory["service"]["error"], MAX_FINDING_CHARS) } : {}) };
    }
    if (isRecord(memory["launch"])) summary["launch"] = pick(memory["launch"], ["high", "max"], figure);
    if (Array.isArray(memory["launches"])) summary["liveLaunches"] = memory["launches"].length;
    if (isRecord(memory["recorded"])) summary["recorded"] = pick(memory["recorded"], ["launches", "withPeak", "oomKilled", "nearMax"], numberOf);
    hub["memory"] = summary;
  }
  return hub;
}

// ---------------------------------------------------------------------------
// docker-health, docker-list

const dockerHealth = operation<Record<string, never>>("docker-health", NO_INPUT, "docker info", async (_input, ctx) => {
  const result = await runDocker(["info", "--format", "{{json .}}"], ctx);
  if (!result.ok) {
    const docker = result.cli ? { cli: true, daemon: false, problem: result.problem } : { cli: false, problem: result.problem };
    return ok("docker-health", `docker: ${result.problem}`, { observedAt: observedAt(), docker });
  }
  let info: unknown;
  try {
    info = JSON.parse(result.stdout);
  } catch {
    info = undefined;
  }
  if (!isRecord(info)) {
    return ok("docker-health", "docker: `docker info` printed output that is unparseable", { observedAt: observedAt(), docker: { cli: true, daemon: false, problem: "docker info output is unparseable" } });
  }
  const security = Array.isArray(info["SecurityOptions"]) ? info["SecurityOptions"] : [];
  const docker: Payload = {
    cli: true,
    daemon: true,
    rootless: security.some((option) => typeof option === "string" && option.split(",").includes("name=rootless")),
    ...(stringOf(info["ServerVersion"]) !== undefined ? { serverVersion: clip(info["ServerVersion"] as string, 50) } : {}),
    ...(numberOf(info["Containers"]) !== undefined ? { containers: info["Containers"] } : {}),
    ...(numberOf(info["ContainersRunning"]) !== undefined ? { running: info["ContainersRunning"] } : {}),
  };
  return ok("docker-health", `docker daemon reachable${docker["rootless"] === true ? " (rootless)" : ""}`, { observedAt: observedAt(), docker });
});

function labelValue(labels: string, name: string): string | undefined {
  for (const label of labels.split(",")) if (label.startsWith(`${name}=`)) return label.slice(name.length + 1);
  return undefined;
}

const dockerList = operation<Record<string, never>>("docker-list", NO_INPUT, "docker ps", async (_input, ctx) => {
  const result = await runDocker(["ps", "-a", "--filter", `label=${RUN_LABEL}`, "--format", "{{json .}}"], ctx);
  if (!result.ok) {
    return ok("docker-list", `docker: ${result.problem}`, { observedAt: observedAt(), docker: { available: false, problem: result.problem }, containers: [], total: 0 });
  }
  const lines = result.stdout.split("\n").filter((line) => line.trim() !== "");
  const containers: Payload[] = [];
  let malformed = 0;
  let unlabelled = 0;
  for (const line of lines) {
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      row = undefined;
    }
    if (!isRecord(row) || typeof row["ID"] !== "string") {
      malformed += 1;
      continue;
    }
    const labels = stringOf(row["Labels"]) ?? "";
    const run = labelValue(labels, RUN_LABEL);
    if (run === undefined || run === "") {
      unlabelled += 1;
      continue;
    }
    const op = labelValue(labels, OPERATION_LABEL);
    const text = (key: string): string | undefined => (typeof row[key] === "string" && row[key] !== "" ? clip(row[key] as string, 200) : undefined);
    containers.push({
      id: clip(row["ID"], 80),
      ...(text("Names") !== undefined ? { name: text("Names") } : {}),
      run: clip(run, 200),
      ...(op !== undefined && op !== "" ? { op: clip(op, 200) } : {}),
      ...(text("CreatedAt") !== undefined ? { createdAt: text("CreatedAt") } : {}),
      ...(text("State") !== undefined ? { state: text("State") } : {}),
      ...(text("Status") !== undefined ? { status: text("Status") } : {}),
      ...(text("Size") !== undefined ? { size: text("Size") } : {}),
    });
  }
  if (lines.length > 0 && malformed === lines.length) {
    return ok("docker-list", "docker: `docker ps` printed output that is unparseable", {
      observedAt: observedAt(), docker: { available: false, problem: `docker ps output is unparseable (${lines.length} line(s))` }, containers: [], total: 0,
    });
  }
  const base: Payload = { observedAt: observedAt(), docker: { available: true }, total: containers.length, ...(malformed > 0 ? { malformed } : {}), ...(unlabelled > 0 ? { unlabelled } : {}) };
  const payload = fitLists(base, { containers });
  return ok("docker-list", `${containers.length} GraphLoom container(s)`, payload);
});

// ---------------------------------------------------------------------------
// disk-usage

const DISK_USAGE = strictShape(
  { runFiles: { type: "boolean", description: `true: also measure the run directories under the hub's state directory and a sample of the runs' worktrees, for at most ${MEASURE_TIMEOUT_MS / 1000} seconds together.` } },
  [],
  { runFiles: true },
);

/** `du -k` of `targets`: a line per finished directory. It is killed at its time limit, and what it had finished by then stands. */
async function diskUse(options: string[], targets: string[], ctx: ExecutorContext, timeout: number): Promise<{ sizes: Map<string, number>; problem?: string }> {
  const { stdout, problem } = await new Promise<{ stdout: string; problem?: string }>((resolve) => {
    execFile(
      "du",
      ["-k", ...options, "--", ...targets],
      { timeout, killSignal: "SIGKILL", maxBuffer: DOCKER_MAX_OUTPUT_BYTES, encoding: "utf8", ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}) },
      // It exits 1 when a file went away under it: only its silence is a problem.
      (error, out, stderr) => resolve({ stdout: out, ...(error !== null && error.killed !== true ? { problem: clip((stderr.trim() || error.message).split("\n")[0]!, MAX_FINDING_CHARS) } : {}) }),
    );
  });
  const sizes = new Map<string, number>();
  // A line cut off by the time limit has no line end.
  for (const line of stdout.split("\n").slice(0, -1)) {
    const parts = /^(\d+)\t(.+)$/.exec(line);
    if (parts !== null) sizes.set(parts[2]!, Number(parts[1]) * 1024);
  }
  return { sizes, ...(problem !== undefined && sizes.size === 0 ? { problem } : {}) };
}

const sum = (values: Iterable<number>): number => [...values].reduce((a, b) => a + b, 0);

/**
 * What the hub's run directories take on the disk (allocated blocks), and its runs' worktrees, which lie in their repositories.
 * Reading every file of a thousand runs can take minutes, so each measure stops at its time limit and says how many directories
 * it finished: a reader sees "at least" or "about", never a wrong total.
 */
async function measureRunFiles(directory: string, ctx: ExecutorContext): Promise<Payload> {
  const runs = path.join(directory, "runs");
  let total: number;
  try {
    total = (await readdir(runs, { withFileTypes: true })).filter((entry) => entry.isDirectory()).length;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, bytes: 0, runs: 0, measured: 0, complete: true };
    return { ok: false, problem: clip(`cannot read ${runs}: ${error instanceof Error ? error.message : String(error)}`, MAX_FINDING_CHARS) };
  }
  // The steps share the job's wall clock: with a short one the worktrees get what the run directories left.
  const deadline = Date.now() + waitMs(ctx, MEASURE_TIMEOUT_MS);
  const wait = (limitMs: number): number => Math.max(100, Math.min(limitMs, deadline - Date.now()));
  const { sizes, problem } = await diskUse(["--max-depth=1"], [runs], ctx, wait(RUN_FILES_TIMEOUT_MS));
  if (problem !== undefined) return { ok: false, problem: `du: ${problem}` };
  // The runs directory itself comes last, once all in it are finished.
  const complete = sizes.delete(runs);
  const worktrees = await measureWorktrees(ctx, deadline, wait);
  return { ok: true, bytes: sum(sizes.values()), runs: Math.max(total, sizes.size), measured: sizes.size, complete, ...(worktrees !== undefined ? { worktrees } : {}) };
}

/** The worktrees (`<repository>/graphloom/<run id>`) of the runs the hub lists: how many exist, and what a few of them take. Undefined when the hub does not say, or the time is up before they are counted. */
async function measureWorktrees(ctx: ExecutorContext, deadline: number, wait: (limitMs: number) => number): Promise<Payload | undefined> {
  const target = hubSocket();
  if ("finding" in target) return undefined;
  const reply = await hubCall({ socket: target.socket, method: "GET", route: `/v1/submissions?archived=true&limit=${HUB_LIST_WINDOW}`, timeoutMs: wait(WORKTREES_TIMEOUT_MS), ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}) });
  if (!reply.ok || !isRecord(reply.body) || !Array.isArray(reply.body["submissions"]) || !Array.isArray(reply.body["archived"])) return undefined;
  const found: string[] = [];
  for (const item of [...reply.body["submissions"], ...reply.body["archived"]]) {
    if (!isRecord(item) || typeof item["runId"] !== "string" || !new RegExp(SAFE_ID).test(item["runId"]) || item["purgedAt"] !== undefined) continue;
    const repository = stringOf(item["repoPath"]) ?? (isRecord(item["input"]) ? stringOf(item["input"]["repoPath"]) : undefined);
    if (repository === undefined || !path.isAbsolute(repository)) continue;
    const worktree = path.join(repository, "graphloom", item["runId"]);
    // Each look can be slow on slow storage; a count cut short would mislead, so then nothing is said.
    if (Date.now() >= deadline || ctx.signal?.aborted === true) return undefined;
    if ((await lstat(worktree).catch(() => undefined))?.isDirectory() === true) found.push(worktree);
  }
  // Run ids are random, so their order picks a fair sample across the ages and the repositories.
  const sample = found.sort((a, b) => (path.basename(a) < path.basename(b) ? -1 : 1)).slice(0, MAX_WORKTREE_SAMPLE);
  const { sizes } = sample.length === 0 ? { sizes: new Map<string, number>() } : await diskUse(["-s"], sample, ctx, wait(WORKTREES_TIMEOUT_MS));
  return { count: found.length, measured: sizes.size, bytes: sum(sizes.values()) };
}

const diskUsage = operation<{ runFiles?: boolean }>("disk-usage", DISK_USAGE, "statfs, du", async (input, ctx) => {
  const directory = environmentValue(HUB_STATE_ENV);
  if (directory === undefined) {
    return ok("disk-usage", `disk: ${HUB_STATE_ENV} is not set`, { observedAt: observedAt(), disk: { ok: false, problem: `${HUB_STATE_ENV} is not set: this run was not launched by a hub` } });
  }
  try {
    const stats = await statfs(directory);
    const totalBytes = stats.blocks * stats.bsize;
    const freeBytes = stats.bavail * stats.bsize;
    return ok("disk-usage", `${freeBytes} of ${totalBytes} bytes free where the hub keeps its state`, {
      observedAt: observedAt(), disk: { ok: true, path: directory, totalBytes, freeBytes, usedBytes: totalBytes - freeBytes, ...(input.runFiles === true ? { runFiles: await measureRunFiles(directory, ctx) } : {}) },
    });
  } catch (error) {
    const problem = clip(`cannot read the file system of ${directory}: ${error instanceof Error ? error.message : String(error)}`, MAX_FINDING_CHARS);
    return ok("disk-usage", `disk: ${problem}`, { observedAt: observedAt(), disk: { ok: false, problem } });
  }
});

// ---------------------------------------------------------------------------
// run-inventory

type InventoryState = (typeof TERMINAL_STATES)[number];

interface InventoryInput {
  scope: "live" | "archived";
  before: string;
  notBefore?: string;
  afterId?: string;
  states?: InventoryState[];
  rehearsal?: boolean;
  graph?: string;
  notGraph?: string;
  unindexed?: boolean;
  purgeRefused?: boolean;
  limit?: number;
}

/** An ISO 8601 UTC instant, as `Date.prototype.toISOString` writes it (seconds required, fraction optional). */
const ISO_UTC = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?Z$/;

function instantProblem(text: string, name = "before"): string | undefined {
  const parts = ISO_UTC.exec(text);
  const time = Date.parse(text);
  if (parts === null || !Number.isFinite(time)) return `${name}: must be an ISO UTC instant such as 2026-11-01T00:00:00Z`;
  // Date.parse rolls 02-30 over to March; a real instant keeps its calendar day.
  if (new Date(time).toISOString().slice(0, 10) !== `${parts[1]}-${parts[2]}-${parts[3]}`) return `${name}: is not a real calendar instant`;
  return undefined;
}

const INVENTORY = strictShape(
  {
    scope: { enum: ["live", "archived"], description: "Which records: live (still in the hub queue) or archived (in the archive index)." },
    before: { type: "string", description: "ISO UTC instant; only records whose last update (live) or archive time (archived) is strictly before it." },
    notBefore: { type: "string", description: "ISO UTC instant; only records updated (live) or archived (archived) at or after it: the cursor for the next page of an oldest-first list (inclusive, so records sharing the instant are not lost; a caller drops the ones it has)." },
    states: { type: "array", minItems: 1, uniqueItems: true, items: { enum: [...TERMINAL_STATES] }, description: "Final states to keep; default all three terminal states." },
    afterId: { type: "string", pattern: SAFE_ID, minLength: 1, maxLength: 128, description: "With notBefore: of the records at that very instant only those whose id comes after this one, so that a page can go on in the middle of many that share an instant." },
    rehearsal: { type: "boolean", description: "true: only rehearsal submissions; false: only the others; absent: both." },
    graph: { type: "string", minLength: 1, maxLength: 128, description: "Only submissions of this graph id." },
    notGraph: { type: "string", minLength: 1, maxLength: 128, description: "Leave out submissions of this graph id." },
    unindexed: { type: "boolean", description: "archived only; true: also the unpurged runs the hub's archive index no longer holds (state `unknown`, `unindexed: true`, and as `archivedAt` a time it was archived at or before). Only with all three states and no rehearsal, graph or notGraph filter: nothing but their age is known." },
    purgeRefused: { type: "boolean", description: "archived only; false: leave out the runs whose last purge or preview the hub refused (`counts.refused` counts them); true: only those; absent: both. From a hub that does not remember refusals, none is refused." },
    limit: { type: "integer", minimum: 1, maximum: MAX_INVENTORY_LIMIT, description: `Most entries returned, oldest first; default ${DEFAULT_INVENTORY_LIMIT}.` },
  },
  ["scope", "before"],
  { scope: "archived", before: "2026-10-01T00:00:00Z", states: ["succeeded"], rehearsal: false, limit: 100 },
  (value) => {
    const problem = instantProblem(value["before"] as string);
    if (problem !== undefined) return problem;
    if (value["notBefore"] !== undefined) {
      const later = instantProblem(value["notBefore"] as string, "notBefore");
      if (later !== undefined) return later;
    }
    if (value["afterId"] !== undefined && value["notBefore"] === undefined) return "afterId: only with notBefore";
    for (const name of ["unindexed", "purgeRefused"]) if (value[name] !== undefined && value["scope"] !== "archived") return `${name}: only with scope archived`;
    const states = value["states"] as string[] | undefined;
    if (value["unindexed"] === true && ((states !== undefined && states.length < TERMINAL_STATES.length) || ["rehearsal", "graph", "notGraph"].some((name) => value[name] !== undefined))) {
      return "unindexed: only with every state and no rehearsal, graph or notGraph filter";
    }
    return states !== undefined && new Set(states).size !== states.length ? "states: must be distinct" : undefined;
  },
);

const instant = (text: string): number => Date.parse(text);

/**
 * A per-category candidate query. The hub's list applies its `limit` to the NEWEST
 * acceptances, but a cleanup needs the OLDEST rows, so this asks for the hub's whole
 * window in one request (narrowed by the state, graph and acceptance-time bound that
 * cannot exclude a candidate), filters locally, sorts oldest first, then cuts to `limit`
 * and to 16 KiB. `windowComplete` says whether the hub returned every row it matched.
 */
const runInventory = operation<InventoryInput>("run-inventory", INVENTORY, "GET /v1/submissions", async (input, ctx) => {
  const empty = (extra: Payload): Payload => ({ scope: input.scope, before: input.before, ...(input.notBefore !== undefined ? { notBefore: input.notBefore } : {}), ...(input.afterId !== undefined ? { afterId: input.afterId } : {}), entries: [], windowComplete: false, ...extra });
  const notBefore = input.notBefore === undefined ? undefined : instant(input.notBefore);
  const target = hubSocket();
  if ("finding" in target) return ok("run-inventory", `run inventory: ${target.finding.problem}`, empty({ observedAt: observedAt(), hub: target.finding }));
  const before = instant(input.before);
  const wanted: readonly string[] = input.states ?? TERMINAL_STATES;
  const query = new URLSearchParams();
  for (const state of wanted) query.append("state", state);
  // acceptedAt never exceeds a record's update or archive time, so a later acceptance cannot qualify.
  query.set("until", new Date(before).toISOString());
  if (input.graph !== undefined) query.set("graph", input.graph);
  query.set("limit", String(HUB_LIST_WINDOW));
  if (input.scope === "archived") query.set("archived", "true");
  const call = { socket: target.socket, timeoutMs: waitMs(ctx, DEFAULT_HUB_REQUEST_TIMEOUT_MS), ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}) };
  const reply = input.unindexed !== undefined || input.purgeRefused !== undefined ? await archivedList(query, call) : await hubCall({ ...call, method: "GET", route: `/v1/submissions?${query}` });
  const at = observedAt();
  if (!reply.ok && reply.status === 400) throw new Error(`the hub refused the list query (${reply.problem}); this is a fault in the executor's query, not in the host`);
  if (!reply.ok) return ok("run-inventory", `run inventory: ${reply.problem}`, empty({ observedAt: at, hub: finding(reply) }));
  if (!isRecord(reply.body) || !Array.isArray(reply.body["submissions"])) {
    return ok("run-inventory", "run inventory: the hub's reply has an unexpected shape", empty({ observedAt: at, hub: { reachable: true, problem: "hub list reply has an unexpected shape (no submissions list)" } }));
  }
  const summaries = isRecord(reply.body["summaries"]) ? reply.body["summaries"] : {};
  const rawArchived = Array.isArray(reply.body["archived"]) ? reply.body["archived"] : [];
  const returnedRows = reply.body["submissions"].length + rawArchived.length;
  const hubMatched = numberOf(reply.body["matched"]);
  const windowComplete = hubMatched !== undefined && hubMatched <= returnedRows;
  const graphOk = (graph: string | undefined): boolean => (input.graph === undefined || graph === input.graph) && (input.notGraph === undefined || graph !== input.notGraph);
  const rehearsalOk = (rehearsal: boolean): boolean => input.rehearsal === undefined || input.rehearsal === rehearsal;
  const unpurged = unpurgedOf(reply.body);
  let refused = 0;
  /** Whether the row passes the `purgeRefused` filter, counting the refused ones. */
  const refusalOk = (id: string): boolean => {
    const isRefused = unpurged?.refused.has(id) === true;
    if (isRefused) refused += 1;
    return input.purgeRefused === undefined || input.purgeRefused === isRefused;
  };
  let skipped = 0;
  const found: { sortAt: number; entry: Payload }[] = [];
  if (input.scope === "live") {
    for (const item of reply.body["submissions"]) {
      if (!isRecord(item) || typeof item["id"] !== "string" || typeof item["runId"] !== "string" || typeof item["state"] !== "string" || typeof item["updatedAt"] !== "string" || !Number.isFinite(instant(item["updatedAt"]))) {
        skipped += 1;
        continue;
      }
      if (!wanted.includes(item["state"]) || !(instant(item["updatedAt"]) < before) || (notBefore !== undefined && instant(item["updatedAt"]) < notBefore)) continue;
      // A submission is drained when no launch holds it any more.
      if (item["launch"] !== undefined && item["launch"] !== null) continue;
      const summary = summaries[item["id"]];
      const graph = isRecord(summary) ? stringOf(summary["graph"]) : undefined;
      const rehearsal = isRecord(item["input"]) && item["input"]["rehearsal"] !== undefined;
      if (!graphOk(graph) || !rehearsalOk(rehearsal)) continue;
      found.push({
        sortAt: instant(item["updatedAt"]),
        entry: { id: item["id"], runId: item["runId"], state: item["state"], updatedAt: item["updatedAt"], ...(graph !== undefined ? { graph: clip(graph, 100) } : {}), rehearsal, drained: true },
      });
    }
  } else {
    for (const item of rawArchived) {
      if (!isRecord(item) || typeof item["id"] !== "string" || typeof item["runId"] !== "string" || typeof item["archivedAt"] !== "string" || typeof item["state"] !== "string" || !Number.isFinite(instant(item["archivedAt"]))) {
        skipped += 1;
        continue;
      }
      // A purged entry has nothing left to archive or purge; it stays in the hub's index but is never a candidate.
      if (item["purgedAt"] !== undefined) continue;
      if (!wanted.includes(item["state"]) || !(instant(item["archivedAt"]) < before) || (notBefore !== undefined && instant(item["archivedAt"]) < notBefore)) continue;
      const graph = stringOf(item["graph"]);
      const rehearsal = item["rehearsal"] !== undefined;
      if (!graphOk(graph) || !rehearsalOk(rehearsal) || !refusalOk(item["id"])) continue;
      found.push({
        sortAt: instant(item["archivedAt"]),
        entry: { id: item["id"], runId: item["runId"], archivedAt: item["archivedAt"], state: item["state"], ...(graph !== undefined ? { graph: clip(graph, 100) } : {}), rehearsal },
      });
    }
    for (const { id, runId, archivedBy } of input.unindexed === true ? unpurged?.unindexed ?? [] : []) {
      if (!(instant(archivedBy) < before) || (notBefore !== undefined && instant(archivedBy) < notBefore) || !refusalOk(id)) continue;
      found.push({ sortAt: instant(archivedBy), entry: { id, runId, archivedAt: archivedBy, state: "unknown", rehearsal: false, unindexed: true } });
    }
  }
  // The hub answers newest first; a cleanup wants the oldest.
  // Ties by id in code-point (UTF-16) order, the comparison the janitor's plan uses, so a cut by `limit` keeps the same subset.
  found.sort((a, b) => a.sortAt - b.sortAt || (String(a.entry["id"]) < String(b.entry["id"]) ? -1 : String(a.entry["id"]) > String(b.entry["id"]) ? 1 : 0));
  // The cursor is a place in that order: at its instant, what comes up to its id was listed.
  const listed = input.afterId === undefined ? 0 : found.filter((row) => row.sortAt === notBefore && String(row.entry["id"]) <= input.afterId!).length;
  found.splice(0, listed);
  const matched = found.length;
  const limit = input.limit ?? DEFAULT_INVENTORY_LIMIT;
  const limited = found.slice(0, limit).map((row) => row.entry);
  const base: Payload = {
    observedAt: at,
    hub: { reachable: true },
    scope: input.scope,
    before: input.before,
    ...(input.notBefore !== undefined ? { notBefore: input.notBefore } : {}), ...(input.afterId !== undefined ? { afterId: input.afterId } : {}),
    windowComplete,
    hubWindow: { ...(hubMatched !== undefined ? { matched: hubMatched } : {}), returned: returnedRows },
    ...(skipped > 0 ? { skipped } : {}),
    ...(unpurged !== undefined ? { unpurged: { total: unpurged.total, refused: unpurged.refused.size, reasons: refusalReasons(unpurged.refused), unindexed: unpurged.unindexed.length } } : {}),
  };
  const fitted = fitLists(base, { entries: limited });
  const returned = (fitted["entries"] as unknown[]).length;
  delete fitted["truncated"];
  const payload: Payload = { ...fitted, counts: { matched, returned, ...(input.purgeRefused !== undefined ? { refused } : {}) } };
  if (matched > returned) {
    payload["truncated"] = { matched, returned, reasons: [...(matched > limit ? ["limit"] : []), ...(limited.length > returned ? ["size"] : [])] };
  }
  const where = input.scope === "live" ? "terminal submission(s)" : "unpurged archive entr" + (returned === 1 ? "y" : "ies");
  return ok("run-inventory", `${returned} of ${matched} ${where} before ${input.before}${windowComplete ? "" : " (the hub's window may hide older rows)"}`, payload);
});

// ---------------------------------------------------------------------------
// hub-purge-preview

interface PurgePreviewInput {
  ids: string[];
}

const PURGE_PREVIEW = strictShape(
  { ids: { type: "array", minItems: 1, maxItems: MAX_PURGE_PREVIEW_IDS, items: { type: "string", pattern: SAFE_ID, maxLength: 128 } } },
  ["ids"],
  { ids: ["s-0f3c"] },
  (value) => (new Set(value["ids"] as string[]).size === (value["ids"] as string[]).length ? undefined : "ids: must be distinct"),
);

const hubPurgePreview = operation<PurgePreviewInput>("hub-purge-preview", PURGE_PREVIEW, "POST /v1/submissions/:id/purge {dryRun}", async (input, ctx) => {
  const at = observedAt();
  const target = hubSocket();
  if ("finding" in target) {
    return ok("hub-purge-preview", `purge preview: ${target.finding.problem}`, { observedAt: at, hub: target.finding, items: [], totalBytes: 0, notAttempted: input.ids.length });
  }
  const deadline = Date.now() + waitMs(ctx, Number.MAX_SAFE_INTEGER);
  const items: Payload[] = [];
  let totalBytes = 0;
  let hub: Payload = { reachable: true };
  for (const id of input.ids) {
    const left = deadline - Date.now();
    if (left <= 0) {
      hub = { reachable: true, problem: "ran out of time before every id was asked about" };
      break;
    }
    // A dry run only: the body is exactly this, and `force` is never sent. No id may take more than half
    // the time left, so one slow answer leaves room for the others.
    const reply = await hubCall({
      socket: target.socket, method: "POST", route: `/v1/submissions/${encodeURIComponent(id)}/purge`, body: { dryRun: true },
      timeoutMs: Math.max(100, Math.min(PURGE_PREVIEW_REQUEST_TIMEOUT_MS, Math.floor(left / 2))), ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    });
    // The hub refusing this id (an error status) or answering it too slowly is that id's outcome; no answer at all, or one that is not usable, stops the preview.
    if (!reply.ok && reply.timedOut === true && ctx.signal?.aborted !== true) {
      items.push({ id, outcome: "refused", timedOut: true, reason: reply.problem });
      continue;
    }
    // A 4xx is the hub's answer about this id; no answer, a 5xx (a hub shutting down) or an unusable reply is the hub, not a refusal.
    if (!reply.ok && (reply.status === undefined || reply.status < 400 || reply.status >= 500)) {
      hub = finding(reply);
      break;
    }
    if (!reply.ok) {
      items.push({ id, outcome: "refused", status: reply.status, reason: clip(neverForces(reply.problem.replace(/^hub answered \d+(: )?/, "") || reply.problem), MAX_FINDING_CHARS) });
      continue;
    }
    const report = reply.body;
    if (!isRecord(report) || numberOf(report["bytes"]) === undefined) {
      items.push({ id, outcome: "refused", reason: "hub purge reply has an unexpected shape" });
      continue;
    }
    const bytes = report["bytes"] as number;
    totalBytes += bytes;
    items.push({
      id, outcome: report["alreadyPurged"] === true ? "already-purged" : "would-remove",
      ...(typeof report["runId"] === "string" ? { runId: clip(report["runId"], 200) } : {}),
      bytes, worktree: typeof report["worktreePath"] === "string",
    });
  }
  const notAttempted = input.ids.length - items.length;
  const payload = fitLists({ observedAt: at, hub, totalBytes, notAttempted }, { items });
  return ok("hub-purge-preview", `purge preview: ${items.length} of ${input.ids.length} id(s) answered, ${totalBytes} bytes would be freed`, payload);
});

// ---------------------------------------------------------------------------
// The write operations: shared pieces

/** Longest wait for one write request to the hub or one `docker rm`. */
const WRITE_REQUEST_TIMEOUT_MS = 120_000;
const MAX_ARCHIVE_ITEMS = 50;
const MAX_PURGE_ITEMS = 20;
const MAX_REMOVE_IDS = 50;
/** A container id or name as Docker allows one: it starts with a letter or digit, so it is never an option. */
const CONTAINER_REF = "^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$";
const CONTAINER_REF_PATTERN = new RegExp(CONTAINER_REF);
const STOPPED_CONTAINER_STATES = ["exited", "created", "dead"];

/** What one hub request came to, for a write: usable, a refusal about this item, too slow, or a hub that cannot be relied on. */
type Hub =
  | { kind: "ok"; body: unknown }
  | { kind: "refused"; status: number; reason: string }
  | { kind: "timedOut"; reason: string }
  | { kind: "transport"; finding: HubFinding };

function classify(reply: HubReply, ctx: ExecutorContext): Hub {
  if (reply.ok) return { kind: "ok", body: reply.body };
  if (reply.timedOut === true && ctx.signal?.aborted !== true) return { kind: "timedOut", reason: reply.problem };
  // A 4xx is the hub's answer about this item; no answer, a 5xx (a hub shutting down) or an unusable reply is the hub.
  if (reply.status !== undefined && reply.status >= 400 && reply.status < 500) {
    return { kind: "refused", status: reply.status, reason: clip(neverForces(reply.problem.replace(/^hub answered \d+(: )?/, "") || reply.problem), MAX_FINDING_CHARS) };
  }
  return { kind: "transport", finding: finding(reply) };
}

/**
 * The hub's purge refusals end "pass force to discard them" (packages/controller/src/delete-run.ts). A model reads
 * these reasons, and this executor never forces, so that advice is replaced by the fact.
 */
const neverForces = (text: string): string => text.replace(/pass force\b[^;.,)]*/gi, "the janitor never forces");

/** How long one request may wait when `left` ms remain for the whole batch: half of it, at most `ceiling`. */
const requestWait = (left: number, ceiling: number): number => Math.max(100, Math.min(ceiling, Math.floor(left / 2)));

/** An item's outcome row: its id, the outcome, and why (clipped). */
function row(itemId: string, outcome: string, reason?: string, extra: Payload = {}): Payload {
  return { id: itemId, outcome, ...(reason !== undefined ? { reason: clip(reason, MAX_FINDING_CHARS) } : {}), ...extra };
}

/** The outcomes that mean the item was acted on. */
const ACTED_OUTCOMES: readonly string[] = ["archived", "purged", "removed"];
/** Outcomes whose effect is unknown by their nature; a `failed` after a request was sent is marked with `unsure`. */
const UNKNOWN_OUTCOMES: readonly string[] = ["timedOut", "inProgress"];
const unsureRows = new WeakSet<Payload>();

/** Marks a row whose action may or may not have happened (the request was sent, the answer was lost or unusable). */
function unsure(item: Payload): Payload {
  unsureRows.add(item);
  return item;
}

/** What a row says about the item, ordered by what a reader needs most: acted or unknown first, `notAttempted` last. */
function priority(item: Payload): number {
  const outcome = item["outcome"] as string;
  if (ACTED_OUTCOMES.includes(outcome) || UNKNOWN_OUTCOMES.includes(outcome) || unsureRows.has(item)) return 0;
  return ({ failed: 1, refused: 2, already: 3, notAttempted: 4 } as Record<string, number>)[outcome] ?? 2;
}

/**
 * The batch's evidence: per-outcome counts (always whole), then `acted` (every id the write was done to) and
 * `unknown` (every id whose outcome is not known: timed out, in progress, or failed after the request was sent;
 * the graph must re-read these before concluding). Both lists sit in the payload's fixed part, so they are never
 * cut: they hold only input ids, at most 50 of at most 128 characters in all (about 6.6 KiB with quotes and commas
 * against a 16 KiB bound, shared between the two lists since an id is in at most one). Only the per-item rows are
 * cut to 16 KiB with the cut counted, lowest priority first: `notAttempted`, `already`, `refused`, `failed`, and
 * the rows of acted and unknown items last.
 */
function batchPayload(base: Payload, outcomeKeys: readonly string[], rows: Payload[]): { payload: Payload; counts: Record<string, number> } {
  const counts: Record<string, number> = Object.fromEntries(outcomeKeys.map((key) => [key, 0]));
  for (const item of rows) counts[item["outcome"] as string] = (counts[item["outcome"] as string] ?? 0) + 1;
  const acted = rows.filter((item) => ACTED_OUTCOMES.includes(item["outcome"] as string)).map((item) => item["id"]);
  const unknown = rows.filter((item) => priority(item) === 0 && !ACTED_OUTCOMES.includes(item["outcome"] as string)).map((item) => item["id"]);
  const ordered = rows.map((item, index) => ({ item, index })).sort((x, y) => priority(x.item) - priority(y.item) || x.index - y.index).map(({ item }) => item);
  return { payload: fitLists({ ...base, counts, acted, unknown }, { items: ordered }), counts };
}

const describeCounts = (counts: Record<string, number>): string =>
  Object.entries(counts).filter(([, n]) => n > 0).map(([key, n]) => `${n} ${key}`).join(", ") || "nothing";

/** `rows` for every id not yet handled, as notAttempted. */
const untouched = (ids: readonly string[], handled: Payload[]): Payload[] => {
  const seen = new Set(handled.map((item) => item["id"]));
  return ids.filter((itemId) => !seen.has(itemId)).map((itemId) => row(itemId, "notAttempted"));
};

const OWN_RUN = "this is the janitor's own run (the run this job executes in)";

/** Whether a launch holds a submission (a null or absent launch is drained). */
const holdsLaunch = (submission: Record<string, unknown>): boolean => submission["launch"] !== undefined && submission["launch"] !== null;

function itemObjects(value: Record<string, unknown>, allowed: readonly string[]): string | undefined {
  for (const [index, item] of (value["items"] as Record<string, unknown>[]).entries()) {
    for (const key of Object.keys(item)) if (!allowed.includes(key)) return `items[${index}].${key}: unknown property`;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// The run lookup: one implementation for `run-lookup` and for `docker-remove`

/** What the hub says a run is, as a container's `graphloom.run` label names it. */
export const RUN_STATES = ["live-terminal-drained", "live-terminal-undrained", "live-nonterminal", "archived", "purged", "unknown"] as const;
type RunState = (typeof RUN_STATES)[number];
/** The states of a run that is over: nothing will launch again, so a container of it may go. */
const FINAL_RUN_STATES: readonly RunState[] = ["live-terminal-drained", "archived", "purged"];

/** One run, looked up: its state (with the hub's own state word for a live one, or why it is `unknown`), or the hub could not be relied on. */
type RunFound = { state: RunState; hubState?: string; reason?: string } | { stop: HubFinding; timedOut?: true };

/**
 * The hub's answer about runs, asked through its detail route (`GET /v1/submissions/<runId>`, which resolves a run id)
 * and, for a run that route does not hold, the archive index (read once per lookup object): a live submission is
 * terminal and drained, terminal with a launch still held, or not terminal; a run that was archived answers 404 like an
 * unknown id (the index tells them apart), and a purged one 410. A purged or archived run is over. Every question
 * is asked afresh, so a run resumed meanwhile is seen as live; only the archive index is kept, an archived run being final.
 */
function runLookup(socket: string, ctx: ExecutorContext, deadline: number): (run: string) => Promise<RunFound> {
  const wait = (ceiling: number): number => Math.max(100, Math.min(ceiling, deadline - Date.now()));
  const signal = ctx.signal !== undefined ? { signal: ctx.signal } : {};
  let archivedRuns: Set<string> | { stop: HubFinding; timedOut?: true } | { incomplete: Set<string> } | undefined;

  const archivedRunIds = async (): Promise<NonNullable<typeof archivedRuns>> => {
    if (archivedRuns !== undefined) return archivedRuns;
    const query = new URLSearchParams({ archived: "true", limit: String(HUB_LIST_WINDOW) });
    for (const state of TERMINAL_STATES) query.append("state", state);
    const answer = classify(await hubCall({ socket, method: "GET", route: `/v1/submissions?${query}`, timeoutMs: wait(DEFAULT_HUB_REQUEST_TIMEOUT_MS), ...signal }), ctx);
    if (answer.kind === "refused") throw new Error(`the hub refused the archive index query (${answer.reason}); this is a fault in the executor's query, not in the host`);
    if (answer.kind === "timedOut") return (archivedRuns = { stop: { reachable: false, problem: answer.reason }, timedOut: true });
    if (answer.kind === "transport") return (archivedRuns = { stop: answer.finding });
    if (!isRecord(answer.body) || !Array.isArray(answer.body["archived"])) return (archivedRuns = { stop: { reachable: true, problem: "hub list reply has an unexpected shape (no archived list)" } });
    const runs = new Set<string>();
    for (const entry of answer.body["archived"]) if (isRecord(entry) && typeof entry["runId"] === "string") runs.add(entry["runId"]);
    const matched = numberOf(answer.body["matched"]);
    const returned = answer.body["archived"].length + (Array.isArray(answer.body["submissions"]) ? answer.body["submissions"].length : 0);
    return (archivedRuns = matched !== undefined && matched <= returned ? runs : { incomplete: runs });
  };

  return async (run) => {
    const answer = classify(await hubCall({ socket, method: "GET", route: `/v1/submissions/${encodeURIComponent(run)}`, timeoutMs: wait(DEFAULT_HUB_REQUEST_TIMEOUT_MS), ...signal }), ctx);
    if (answer.kind === "timedOut") return { stop: { reachable: false, problem: answer.reason }, timedOut: true };
    if (answer.kind === "transport") return { stop: answer.finding };
    if (answer.kind === "ok") {
      const submission = answer.body;
      if (!isRecord(submission) || submission["runId"] !== run || typeof submission["state"] !== "string") return { state: "unknown", reason: `the hub's reply for run ${run} has an unexpected shape` };
      const hubState = clip(submission["state"], 40);
      if (!(TERMINAL_STATES as readonly string[]).includes(submission["state"])) return { state: "live-nonterminal", hubState };
      return holdsLaunch(submission) ? { state: "live-terminal-undrained", hubState } : { state: "live-terminal-drained", hubState };
    }
    // Not in the queue. Purged runs answer 410 (they are archived, so terminal). An archived one that is not
    // purged answers a 404 like an unknown id does, so the archive index tells them apart.
    if (answer.status === 410) return { state: "purged" };
    if (answer.status !== 404) return { state: "unknown", reason: `the hub refused the lookup of run ${run}: ${answer.reason}` };
    const runs = await archivedRunIds();
    if ("stop" in runs) return { stop: runs.stop, ...("timedOut" in runs ? { timedOut: true as const } : {}) };
    if (runs instanceof Set) return runs.has(run) ? { state: "archived" } : { state: "unknown", reason: `run ${run} is not known to this hub (the container may belong to another hub)` };
    return runs.incomplete.has(run) ? { state: "archived" } : { state: "unknown", reason: `run ${run} is not known to this hub (its archive index window may hide it)` };
  };
}

// ---------------------------------------------------------------------------
// run-lookup

const MAX_LOOKUP_RUNS = 50;

interface RunLookupInput {
  runIds: string[];
}

const RUN_LOOKUP = strictShape(
  { runIds: { type: "array", minItems: 1, maxItems: MAX_LOOKUP_RUNS, items: { type: "string", pattern: SAFE_ID, maxLength: 128 }, description: "Run ids, as a container's graphloom.run label names them (not submission ids)." } },
  ["runIds"],
  { runIds: ["run-0f3c"] },
  (value) => (new Set(value["runIds"] as string[]).size === (value["runIds"] as string[]).length ? undefined : "runIds: must be distinct"),
);

/**
 * What the hub says each named run is: `live-terminal-drained`, `live-terminal-undrained` (a launch still holds it),
 * `live-nonterminal`, `archived`, `purged` or `unknown` (the hub does not hold it, or its answer cannot be read; `reason`
 * says which). `known` is false only for `unknown`. It asks the hub exactly as `docker-remove` does before a removal
 * (the same `runLookup`), so a run reported here as drained, archived or purged is one `docker-remove` accepts. A hub that
 * cannot be relied on is the result's `hub` finding and the runs not asked about are `notAttempted`.
 */
const runLookupOperation = operation<RunLookupInput>("run-lookup", RUN_LOOKUP, "GET /v1/submissions/:runId (+ the archive index)", async (input, ctx) => {
  const at = observedAt();
  const target = hubSocket();
  if ("finding" in target) {
    return ok("run-lookup", `run lookup: ${target.finding.problem}`, { observedAt: at, hub: target.finding, counts: lookupCounts([]), items: [], notAttempted: input.runIds.length });
  }
  const deadline = Date.now() + waitMs(ctx, Number.MAX_SAFE_INTEGER);
  const lookup = runLookup(target.socket, ctx, deadline);
  const items: Payload[] = [];
  let hub: Payload = { reachable: true };
  for (const runId of input.runIds) {
    if (deadline - Date.now() <= 0) {
      hub = { reachable: true, problem: "ran out of time before every run was asked about" };
      break;
    }
    const found = await lookup(runId);
    if ("stop" in found) {
      hub = found.stop;
      break;
    }
    items.push({ runId, known: found.state !== "unknown", state: found.state, ...(found.hubState !== undefined ? { hubState: found.hubState } : {}), ...(found.reason !== undefined ? { reason: clip(found.reason, 160) } : {}) });
  }
  const payload = fitLists({ observedAt: at, hub, counts: lookupCounts(items), notAttempted: input.runIds.length - items.length }, { items });
  return ok("run-lookup", `run lookup: ${describeCounts(lookupCounts(items))} of ${input.runIds.length} run(s)`, payload);
});

function lookupCounts(items: readonly Payload[]): Record<string, number> {
  const counts: Record<string, number> = Object.fromEntries(RUN_STATES.map((state) => [state, 0]));
  for (const item of items) counts[item["state"] as string] = (counts[item["state"] as string] ?? 0) + 1;
  return counts;
}

// ---------------------------------------------------------------------------
// hub-archive

interface ArchiveInput {
  items: { id: string; expectState: InventoryState; expectUpdatedAt: string }[];
}

const ARCHIVE = strictShape(
  {
    items: {
      type: "array", minItems: 1, maxItems: MAX_ARCHIVE_ITEMS,
      items: {
        type: "object", additionalProperties: false, required: ["id", "expectState", "expectUpdatedAt"],
        properties: {
          id: { type: "string", pattern: SAFE_ID, maxLength: 128, description: "The submission id (not its run id)." },
          expectState: { enum: [...TERMINAL_STATES], description: "The final state the plan saw." },
          expectUpdatedAt: { type: "string", description: "The submission's updatedAt the plan saw (ISO UTC); a different one means it changed since." },
        },
      },
    },
  },
  ["items"],
  { items: [{ id: "s-0f3c", expectState: "succeeded", expectUpdatedAt: "2026-10-01T12:00:00.000Z" }] },
  (value) => {
    const unknown = itemObjects(value, ["id", "expectState", "expectUpdatedAt"]);
    if (unknown !== undefined) return unknown;
    const items = value["items"] as ArchiveInput["items"];
    for (const [index, item] of items.entries()) {
      const problem = instantProblem(item.expectUpdatedAt, `items[${index}].expectUpdatedAt`);
      if (problem !== undefined) return problem;
    }
    return new Set(items.map((item) => item.id)).size === items.length ? undefined : "items: ids must be distinct";
  },
);

/**
 * Archives each named submission after re-reading it from the hub (`GET /v1/submissions/:id`) at that moment:
 * it must still be in the state and at the `updatedAt` the plan saw (a submission resumed since has neither),
 * terminal, with no live launch, and not the run this job executes in. Then `POST /v1/submissions/:id/archive`
 * with an empty body (not `/commands`: the server ignores a command id; archiving an archived id answers its
 * tombstone, which is what makes a retry safe and is reported `already`). One item's refusal never stops the
 * others. A hub that cannot be relied on (a transport fault, or any timeout) stops the batch and the rest are
 * `notAttempted`: a timeout or fault after the archive request was sent leaves that item `timedOut` or `failed`
 * and listed under `unknown`; before it (the detail read) the item is `notAttempted`.
 */
const hubArchive = operation<ArchiveInput>("hub-archive", ARCHIVE, "GET + POST /v1/submissions/:id[/archive]", async (input, ctx) => {
  const ids = input.items.map((item) => item.id);
  const keys = ["archived", "already", "refused", "timedOut", "failed", "notAttempted"] as const;
  const at = observedAt();
  const target = hubSocket();
  const finish = (rows: Payload[], hub: Payload): JobOutput => {
    const all = [...rows, ...untouched(ids, rows)];
    const { payload, counts } = batchPayload({ observedAt: at, hub }, keys, all);
    return ok("hub-archive", `archive: ${describeCounts(counts)} of ${ids.length} item(s)`, payload);
  };
  if ("finding" in target) return finish([], target.finding);
  const deadline = Date.now() + waitMs(ctx, Number.MAX_SAFE_INTEGER);
  const rows: Payload[] = [];
  const call = (method: "GET" | "POST", route: string, body?: unknown): Promise<Hub> =>
    hubCall({
      socket: target.socket, method, route, ...(body !== undefined ? { body } : {}),
      timeoutMs: requestWait(deadline - Date.now(), WRITE_REQUEST_TIMEOUT_MS), ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    }).then((reply) => classify(reply, ctx));
  /**
   * The hub cannot be relied on, so the batch stops and the rest are `notAttempted`. `sent` says the write request
   * went out before the fault: then the archive may have happened (`timedOut`, or `failed` marked unknown); before
   * that (the detail read) a timeout leaves the item `notAttempted`.
   */
  const stopped = (itemId: string, answer: Hub & { kind: "transport" | "timedOut" }, sent: boolean): JobOutput => {
    const hub = answer.kind === "transport" ? answer.finding : { reachable: false, problem: answer.reason };
    if (answer.kind === "timedOut") {
      if (sent) rows.push(row(itemId, "timedOut", `${answer.reason}; the archive may still have happened, so read the submission again before concluding`));
    } else {
      rows.push(sent ? unsure(row(itemId, "failed", hub.problem)) : row(itemId, "failed", hub.problem));
    }
    return finish(rows, hub);
  };
  for (const wanted of input.items) {
    if (deadline - Date.now() <= 0) return finish(rows, { reachable: true, problem: "ran out of time before every item was handled" });
    const route = `/v1/submissions/${encodeURIComponent(wanted.id)}`;
    const read = await call("GET", route);
    if (read.kind === "transport" || read.kind === "timedOut") return stopped(wanted.id, read, false);
    let wasLive = false;
    if (read.kind === "refused") {
      // Not in the queue: archived already (404, or 410 once purged), or unknown. Archiving answers which; it never archives a record that is not live.
      if (read.status !== 404 && read.status !== 410) {
        rows.push(row(wanted.id, "refused", read.reason, { status: read.status }));
        continue;
      }
    } else {
      wasLive = true;
      const submission = read.body;
      if (!isRecord(submission) || typeof submission["id"] !== "string" || typeof submission["state"] !== "string" || typeof submission["updatedAt"] !== "string" || !Number.isFinite(instant(submission["updatedAt"]))) {
        rows.push(row(wanted.id, "refused", "the hub's reply for this submission has an unexpected shape"));
        continue;
      }
      const refusal =
        submission["id"] !== wanted.id ? `the hub resolved this id to submission ${clip(submission["id"], 100)}: pass the submission id, not a run id`
        : stringOf(submission["runId"]) === ctx.runId ? `${OWN_RUN}; it is archived by a later run`
        : !(TERMINAL_STATES as readonly string[]).includes(submission["state"]) ? `state ${clip(submission["state"], 40)} is not terminal`
        : submission["state"] !== wanted.expectState ? `state is ${submission["state"]}, expected ${wanted.expectState}`
        : instant(submission["updatedAt"]) !== instant(wanted.expectUpdatedAt) ? `updatedAt changed since the plan (hub ${submission["updatedAt"]}, plan ${wanted.expectUpdatedAt})`
        : holdsLaunch(submission) ? "its launch is not drained"
        : undefined;
      if (refusal !== undefined) {
        rows.push(row(wanted.id, "refused", refusal, { state: submission["state"] }));
        continue;
      }
    }
    const archive = await call("POST", `${route}/archive`, {});
    if (archive.kind === "transport" || archive.kind === "timedOut") return stopped(wanted.id, archive, true);
    if (archive.kind === "refused") {
      rows.push(row(wanted.id, "refused", archive.status === 404 ? `not found on the hub (${archive.reason})` : archive.reason, { status: archive.status }));
      continue;
    }
    const tombstone = archive.body;
    if (!isRecord(tombstone) || tombstone["archived"] !== true || typeof tombstone["id"] !== "string") {
      rows.push(unsure(row(wanted.id, "failed", "the hub's archive reply has an unexpected shape; read the submission again before retrying")));
      continue;
    }
    if (tombstone["id"] !== wanted.id) {
      rows.push(row(wanted.id, "refused", `the hub resolved this id to submission ${clip(tombstone["id"], 100)}: pass the submission id, not a run id`));
      continue;
    }
    rows.push(row(wanted.id, wasLive ? "archived" : "already"));
  }
  return finish(rows, { reachable: true });
}, "write");

// ---------------------------------------------------------------------------
// hub-purge

/** The hub's text for a purge of an id that another request is already purging. */
const PURGE_RUNNING = /^a purge of submission \S+ is already running$/;

interface PurgeInput {
  items: { id: string; archivedBefore: string }[];
}

const PURGE = strictShape(
  {
    items: {
      type: "array", minItems: 1, maxItems: MAX_PURGE_ITEMS,
      items: {
        type: "object", additionalProperties: false, required: ["id", "archivedBefore"],
        properties: {
          id: { type: "string", pattern: SAFE_ID, maxLength: 128, description: "The archived submission's id." },
          archivedBefore: { type: "string", description: "ISO UTC cutoff the plan used: purged only if it was archived strictly before it." },
        },
      },
    },
  },
  ["items"],
  { items: [{ id: "s-0f3c", archivedBefore: "2026-09-01T00:00:00Z" }] },
  (value) => {
    const unknown = itemObjects(value, ["id", "archivedBefore"]);
    if (unknown !== undefined) return unknown;
    const items = value["items"] as PurgeInput["items"];
    for (const [index, item] of items.entries()) {
      const problem = instantProblem(item.archivedBefore, `items[${index}].archivedBefore`);
      if (problem !== undefined) return problem;
    }
    return new Set(items.map((item) => item.id)).size === items.length ? undefined : "items: ids must be distinct";
  },
);

/**
 * Purges each named archived submission's run files through `POST /v1/submissions/:id/purge`. The body is always
 * the explicit `{}`: this executor accepts and forwards no `force` (the hub's refusals of a worktree with
 * uncommitted changes, a branch with extra commits or a live controller stand) and no `dryRun` (an empty body
 * would also be a real purge, so it is never sent empty). The hub has no per-id archive read, so the archive
 * index is read once per batch (`GET /v1/submissions?archived=true`): an entry is purged only if it is there,
 * has no `purgedAt` and was archived strictly before the plan's cutoff. An item the index does not hold is looked for
 * among the runs it dropped (`unpurged.unindexed`) and judged in the same way. An entry already purged is `already`.
 * A hub refusal is that item's outcome, not a failure; an item the hub answers too slowly is `timedOut`, and one the hub says is being purged by another request is `inProgress` (both unknown).
 */
const hubPurge = operation<PurgeInput>("hub-purge", PURGE, "GET /v1/submissions?archived=true + POST /v1/submissions/:id/purge {}", async (input, ctx) => {
  const ids = input.items.map((item) => item.id);
  const keys = ["purged", "already", "refused", "inProgress", "timedOut", "failed", "notAttempted"] as const;
  const at = observedAt();
  const target = hubSocket();
  let bytesFreed = 0;
  const finish = (rows: Payload[], hub: Payload): JobOutput => {
    const all = [...rows, ...untouched(ids, rows)];
    const { payload, counts } = batchPayload({ observedAt: at, hub, bytesFreed }, keys, all);
    return ok("hub-purge", `purge: ${describeCounts(counts)} of ${ids.length} item(s), ${bytesFreed} bytes freed`, payload);
  };
  if ("finding" in target) return finish([], target.finding);
  const deadline = Date.now() + waitMs(ctx, Number.MAX_SAFE_INTEGER);
  const signal = ctx.signal !== undefined ? { signal: ctx.signal } : {};
  // Every candidate was archived before its cutoff, and an acceptance never follows its archiving: `until` narrows the index read.
  const latest = Math.max(...input.items.map((item) => instant(item.archivedBefore)));
  const query = new URLSearchParams({ archived: "true", until: new Date(latest).toISOString(), limit: String(HUB_LIST_WINDOW) });
  const index = classify(await hubCall({ socket: target.socket, method: "GET", route: `/v1/submissions?${query}`, timeoutMs: requestWait(deadline - Date.now(), DEFAULT_HUB_REQUEST_TIMEOUT_MS), ...signal }), ctx);
  if (index.kind === "refused") throw new Error(`the hub refused the archive index query (${index.reason}); this is a fault in the executor's query, not in the host`);
  if (index.kind === "timedOut") return finish([], { reachable: false, problem: index.reason });
  if (index.kind === "transport") return finish([], index.finding);
  if (!isRecord(index.body) || !Array.isArray(index.body["archived"])) return finish([], { reachable: true, problem: "hub list reply has an unexpected shape (no archived list)" });
  const entries = new Map<string, Record<string, unknown>>();
  for (const entry of index.body["archived"]) if (isRecord(entry) && typeof entry["id"] === "string") entries.set(entry["id"], entry);
  const matched = numberOf(index.body["matched"]);
  const windowComplete = matched !== undefined && matched <= (Array.isArray(index.body["submissions"]) ? index.body["submissions"].length : 0) + index.body["archived"].length;
  if (input.items.some((item) => !entries.has(item.id))) {
    // The time of a run the index dropped is one it was archived at or before, so what holds for that time holds for the run.
    const dropped = await archivedList(new URLSearchParams({ archived: "true", limit: "1" }), { socket: target.socket, timeoutMs: requestWait(deadline - Date.now(), DEFAULT_HUB_REQUEST_TIMEOUT_MS), ...signal });
    for (const { id, archivedBy } of (dropped.ok && isRecord(dropped.body) ? unpurgedOf(dropped.body) : undefined)?.unindexed ?? []) if (!entries.has(id)) entries.set(id, { id, archivedAt: archivedBy });
  }

  const rows: Payload[] = [];
  let hub: Payload = { reachable: true };
  for (const wanted of input.items) {
    const left = deadline - Date.now();
    if (left <= 0) {
      hub = { reachable: true, problem: "ran out of time before every item was handled" };
      break;
    }
    const entry = entries.get(wanted.id);
    if (entry === undefined) {
      rows.push(row(wanted.id, "refused", `not an archived entry in the hub's archive index${windowComplete ? "" : " (the hub's window may hide it)"}`));
      continue;
    }
    if (entry["purgedAt"] !== undefined) {
      rows.push(row(wanted.id, "already", undefined, typeof entry["purgedAt"] === "string" ? { purgedAt: entry["purgedAt"] } : {}));
      continue;
    }
    const archivedAt = stringOf(entry["archivedAt"]);
    if (archivedAt === undefined || !Number.isFinite(instant(archivedAt))) {
      rows.push(row(wanted.id, "refused", "its archive entry has no usable archivedAt"));
      continue;
    }
    if (!(instant(archivedAt) < instant(wanted.archivedBefore))) {
      rows.push(row(wanted.id, "refused", `archived at ${archivedAt}, which is not before the plan's cutoff ${wanted.archivedBefore}`));
      continue;
    }
    // The body is always exactly `{}`: no force, no dryRun, and never empty.
    const sentAt = Date.now();
    const answer = classify(await hubCall({ socket: target.socket, method: "POST", route: `/v1/submissions/${encodeURIComponent(wanted.id)}/purge`, body: {}, timeoutMs: requestWait(left, WRITE_REQUEST_TIMEOUT_MS), ...signal }), ctx);
    if (answer.kind === "timedOut") {
      rows.push(row(wanted.id, "timedOut", `${answer.reason}; the purge may still have happened, so re-read before concluding`));
      continue;
    }
    if (answer.kind === "transport") {
      rows.push(unsure(row(wanted.id, "failed", answer.finding.problem)));
      hub = answer.finding;
      break;
    }
    if (answer.kind === "refused") {
      // The hub's 409 for a second purge of an id (apps/graphloom/src/hub-server.ts: `a purge of submission <id> is
      // already running`) is the only refusal that says another request is doing the work: the item may be purged by
      // the time this answer is read. Nothing but that exact text tells it from the hub's other 409s (a live
      // submission, a dirty worktree, extra commits, a live controller), so it is matched by that text.
      if (answer.status === 409 && PURGE_RUNNING.test(answer.reason)) {
        rows.push(row(wanted.id, "inProgress", "a purge of this submission is already running; re-read before concluding"));
      } else rows.push(row(wanted.id, "refused", answer.reason, { status: answer.status }));
      continue;
    }
    const report = answer.body;
    if (!isRecord(report) || typeof report["id"] !== "string") {
      rows.push(unsure(row(wanted.id, "failed", "the hub's purge reply has an unexpected shape; run it again to see whether it happened")));
      continue;
    }
    const bytes = numberOf(report["bytes"]) ?? 0;
    const purgedAt = stringOf(report["purgedAt"]);
    const indexError = stringOf(report["indexError"]);
    // `alreadyPurged` in the hub's reply means the run's state directory is gone, not that the entry was purged before:
    // the hub marks `purgedAt` on every purge and keeps the FIRST time. The index read above showed this entry unpurged,
    // so the item is `already` only when the reply's purgedAt is older than this request (another purge got there between
    // the read and the request); otherwise this call set it, and a purge with nothing on disk is still a purge.
    const priorPurge = report["alreadyPurged"] === true && purgedAt !== undefined && Number.isFinite(instant(purgedAt)) && instant(purgedAt) < sentAt;
    if (priorPurge) {
      rows.push(row(wanted.id, "already", undefined, { purgedAt }));
      continue;
    }
    const noFiles = report["alreadyPurged"] === true;
    bytesFreed += bytes;
    rows.push(row(wanted.id, "purged", noFiles ? "no files on disk; the entry is now marked purged" : undefined, { bytes, ...(purgedAt !== undefined ? { purgedAt } : {}), ...(indexError !== undefined ? { indexError: clip(indexError, 200) } : {}) }));
  }
  return finish(rows, hub);
}, "write");

// ---------------------------------------------------------------------------
// docker-remove

interface RemoveInput {
  ids: string[];
}

const REMOVE = strictShape(
  { ids: { type: "array", minItems: 1, maxItems: MAX_REMOVE_IDS, items: { type: "string", pattern: CONTAINER_REF, maxLength: 128 }, description: "Container ids or names." } },
  ["ids"],
  { ids: ["gl-run-1-exec"] },
  (value) => (new Set(value["ids"] as string[]).size === (value["ids"] as string[]).length ? undefined : "ids: must be distinct"),
);

/**
 * Removes each named container with `docker rm -v <id>` (never `-f`, never an image or volume) after
 * inspecting it at that moment: it must carry the `graphloom.run` label, be stopped (exited, created or
 * dead; a running, restarting or paused container is refused), and its run must be KNOWN to the hub as a
 * terminal submission with no live launch: from the queue (`GET /v1/submissions/<runId>`) or, for an
 * archived run, from the archive index. An unknown run is refused (the container may be another hub's).
 * A container already gone is `already`. The removal names the full id inspect returned, so a name that
 * was re-bound meanwhile is not removed instead.
 */
const dockerRemove = operation<RemoveInput>("docker-remove", REMOVE, "docker inspect + docker rm -v", async (input, ctx) => {
  const keys = ["removed", "already", "refused", "timedOut", "failed", "notAttempted"] as const;
  const at = observedAt();
  const target = hubSocket();
  let dockerFinding: Payload = { available: true };
  const finish = (rows: Payload[], hub: Payload): JobOutput => {
    const all = [...rows, ...untouched(input.ids, rows)];
    const { payload, counts } = batchPayload({ observedAt: at, docker: dockerFinding, hub }, keys, all);
    return ok("docker-remove", `docker remove: ${describeCounts(counts)} of ${input.ids.length} container(s)`, payload);
  };
  // Without the hub no run can be checked, so nothing is inspected, let alone removed.
  if ("finding" in target) return finish([], target.finding);
  const deadline = Date.now() + waitMs(ctx, Number.MAX_SAFE_INTEGER);
  const wait = (ceiling: number): number => Math.max(100, Math.min(ceiling, deadline - Date.now()));
  const lookup = runLookup(target.socket, ctx, deadline);

  /**
   * Whether the hub holds `run` as an over run (terminal and drained, archived or purged), asked afresh for every
   * container just before its `docker rm`: a run resumed since an earlier container of the batch was checked must stop
   * its other containers being removed. The question is `run-lookup`'s.
   */
  const lookupRun = async (run: string): Promise<{ known: true } | { refusal: string } | { stop: HubFinding; timedOut?: true }> => {
    if (run === ctx.runId) return { refusal: `the container belongs to ${OWN_RUN}` };
    if (!new RegExp(SAFE_ID).test(run)) return { refusal: "its graphloom.run label is not a run id" };
    const found = await lookup(run);
    if ("stop" in found) return found;
    if (FINAL_RUN_STATES.includes(found.state)) return { known: true };
    if (found.state === "live-nonterminal") return { refusal: `run ${run} is ${found.hubState ?? "live"}, not terminal` };
    if (found.state === "live-terminal-undrained") return { refusal: `run ${run} has a launch that is not drained` };
    return { refusal: found.reason ?? `run ${run} is not known to this hub` };
  };

  const rows: Payload[] = [];
  let hub: Payload = { reachable: true };
  for (const ref of input.ids) {
    if (deadline - Date.now() <= 0) {
      dockerFinding = { available: true, problem: "ran out of time before every container was handled" };
      break;
    }
    const inspected = await runDocker(["inspect", "--type", "container", ref], ctx, wait(DOCKER_TIMEOUT_MS));
    if (!inspected.ok) {
      if (inspected.cli && /no such (container|object)/i.test(inspected.problem)) {
        rows.push(row(ref, "already", "no such container"));
        continue;
      }
      dockerFinding = { available: false, problem: inspected.problem };
      // A timeout here is before anything was removed: the container stays `notAttempted`.
      if (inspected.cli && inspected.timedOut !== true) rows.push(row(ref, "failed", inspected.problem));
      break;
    }
    let container: unknown;
    try {
      const parsed: unknown = JSON.parse(inspected.stdout);
      container = Array.isArray(parsed) ? parsed[0] : undefined;
    } catch {
      container = undefined;
    }
    const containerId = isRecord(container) ? stringOf(container["Id"]) : undefined;
    if (!isRecord(container) || containerId === undefined || !CONTAINER_REF_PATTERN.test(containerId)) {
      rows.push(row(ref, "refused", "docker inspect printed output that is unusable"));
      continue;
    }
    const labels = isRecord(container["Config"]) && isRecord(container["Config"]["Labels"]) ? container["Config"]["Labels"] : {};
    const run = stringOf(labels[RUN_LABEL]);
    if (run === undefined || run === "") {
      rows.push(row(ref, "refused", `not a GraphLoom container: it has no ${RUN_LABEL} label`));
      continue;
    }
    const state = isRecord(container["State"]) ? container["State"] : {};
    const status = stringOf(state["Status"]);
    if (status === undefined || !STOPPED_CONTAINER_STATES.includes(status) || state["Running"] === true) {
      rows.push(row(ref, "refused", `container is ${status ?? "in an unknown state"}, not stopped (only exited, created or dead containers are removed)`, { run: clip(run, 200) }));
      continue;
    }
    const lookup = await lookupRun(run);
    if ("stop" in lookup) {
      // Nothing was removed: a lookup that timed out leaves the container `notAttempted`.
      if (lookup.timedOut !== true) rows.push(row(ref, "failed", lookup.stop.problem));
      hub = lookup.stop;
      break;
    }
    if ("refusal" in lookup) {
      rows.push(row(ref, "refused", lookup.refusal, { run: clip(run, 200) }));
      continue;
    }
    // The full id, not the name or prefix that was given: what was inspected is what is removed.
    const removed = await runDocker(["rm", "-v", containerId], ctx, wait(WRITE_REQUEST_TIMEOUT_MS));
    if (removed.ok) rows.push(row(ref, "removed", undefined, { run: clip(run, 200) }));
    else if (removed.cli && /no such container/i.test(removed.problem)) rows.push(row(ref, "already", "no such container"));
    // The rm was sent: after a timeout or an error that is not "no such container", the container may be gone.
    else if (removed.timedOut === true) rows.push(row(ref, "timedOut", `${removed.problem}; the removal may still have happened, so re-read before concluding`));
    else rows.push(unsure(row(ref, "failed", removed.problem)));
  }
  return finish(rows, hub);
}, "write");

// ---------------------------------------------------------------------------
// record

interface RecordInput {
  label: string;
  data: unknown;
}

const RECORD = strictShape(
  { label: { type: "string", minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9._:-]+$" }, data: { description: `Any JSON value; at most ${MAX_RECORD_DATA_BYTES} bytes serialized and ${MAX_RECORD_DEPTH} levels deep.` } },
  ["label", "data"],
  { label: "plan", data: { candidates: [] } },
  (value) => {
    const problem = jsonProblem(value["data"]);
    if (problem !== undefined) return problem;
    const size = bytesOf(value["data"]);
    return size > MAX_RECORD_DATA_BYTES ? `data: ${size} bytes exceeds the ${MAX_RECORD_DATA_BYTES} byte limit` : undefined;
  },
);

const record = operation<RecordInput>("record", RECORD, "echo", async (input) =>
  ok("record", `recorded ${input.label}`, { label: input.label, data: input.data }),
);

export const executors = [hubHealth, dockerHealth, diskUsage, dockerList, runInventory, hubPurgePreview, runLookupOperation, record, hubArchive, hubPurge, dockerRemove];
