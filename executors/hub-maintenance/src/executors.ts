// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The hub maintenance executors: a small set of typed, fixed, read-only
 * operations on the host a hub runs on. None takes a command, a path or a
 * query; each reads one thing and reports it bounded.
 *
 * A problem with the host (no Docker, a stopped daemon, a hub that does not
 * answer) is a finding the graph reports, returned as an `ok` result that says
 * so. Only an input the schema refuses, or a fault in this package, is `failed`.
 */
import { execFile } from "node:child_process";
import { statfs } from "node:fs/promises";
import { defineExecutor, jsonSchemaProblem, type ExecutorContext, type ExecutorDefinition, type ExecutorInputShape } from "@graphloom/sdk";
import { DEFAULT_HUB_REQUEST_TIMEOUT_MS, hubCall, type HubReply } from "./hub-socket.js";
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
): ExecutorDefinition<TInput, JobOutput> {
  return defineExecutor<TInput, JobOutput>({
    id: `graphloom.hub-maintenance/${name}`,
    version: HUB_MAINTENANCE_EXECUTOR_VERSION,
    effect: "read",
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

type DockerResult = { ok: true; stdout: string } | { ok: false; cli: boolean; problem: string };

function runDocker(args: string[], ctx: ExecutorContext): Promise<DockerResult> {
  return new Promise((resolve) => {
    execFile(
      "docker",
      args,
      { timeout: waitMs(ctx, DOCKER_TIMEOUT_MS), killSignal: "SIGKILL", maxBuffer: DOCKER_MAX_OUTPUT_BYTES, encoding: "utf8", env: process.env, ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}) },
      (error, stdout, stderr) => {
        if (error === null) return resolve({ ok: true, stdout });
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return resolve({ ok: false, cli: false, problem: "docker not found on PATH" });
        if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return resolve({ ok: false, cli: true, problem: `docker printed more than ${DOCKER_MAX_OUTPUT_BYTES} bytes` });
        if ((error as { killed?: boolean }).killed === true) return resolve({ ok: false, cli: true, problem: `docker timed out after ${waitMs(ctx, DOCKER_TIMEOUT_MS)} ms` });
        const said = (stderr.trim() || stdout.trim() || error.message).split("\n")[0]!;
        resolve({ ok: false, cli: true, problem: clip(said, MAX_FINDING_CHARS) });
      },
    );
  });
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

const diskUsage = operation<Record<string, never>>("disk-usage", NO_INPUT, "statfs", async () => {
  const directory = environmentValue(HUB_STATE_ENV);
  if (directory === undefined) {
    return ok("disk-usage", `disk: ${HUB_STATE_ENV} is not set`, { observedAt: observedAt(), disk: { ok: false, problem: `${HUB_STATE_ENV} is not set: this run was not launched by a hub` } });
  }
  try {
    const stats = await statfs(directory);
    const totalBytes = stats.blocks * stats.bsize;
    const freeBytes = stats.bavail * stats.bsize;
    return ok("disk-usage", `${freeBytes} of ${totalBytes} bytes free where the hub keeps its state`, {
      observedAt: observedAt(), disk: { ok: true, path: directory, totalBytes, freeBytes, usedBytes: totalBytes - freeBytes },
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
  states?: InventoryState[];
  rehearsal?: boolean;
  graph?: string;
  notGraph?: string;
  limit?: number;
}

/** An ISO 8601 UTC instant, as `Date.prototype.toISOString` writes it (seconds required, fraction optional). */
const ISO_UTC = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?Z$/;

function instantProblem(text: string): string | undefined {
  const parts = ISO_UTC.exec(text);
  const time = Date.parse(text);
  if (parts === null || !Number.isFinite(time)) return "before: must be an ISO UTC instant such as 2026-11-01T00:00:00Z";
  // Date.parse rolls 02-30 over to March; a real instant keeps its calendar day.
  if (new Date(time).toISOString().slice(0, 10) !== `${parts[1]}-${parts[2]}-${parts[3]}`) return "before: is not a real calendar instant";
  return undefined;
}

const INVENTORY = strictShape(
  {
    scope: { enum: ["live", "archived"], description: "Which records: live (still in the hub queue) or archived (in the archive index)." },
    before: { type: "string", description: "ISO UTC instant; only records whose last update (live) or archive time (archived) is strictly before it." },
    states: { type: "array", minItems: 1, uniqueItems: true, items: { enum: [...TERMINAL_STATES] }, description: "Final states to keep; default all three terminal states." },
    rehearsal: { type: "boolean", description: "true: only rehearsal submissions; false: only the others; absent: both." },
    graph: { type: "string", minLength: 1, maxLength: 128, description: "Only submissions of this graph id." },
    notGraph: { type: "string", minLength: 1, maxLength: 128, description: "Leave out submissions of this graph id." },
    limit: { type: "integer", minimum: 1, maximum: MAX_INVENTORY_LIMIT, description: `Most entries returned, oldest first; default ${DEFAULT_INVENTORY_LIMIT}.` },
  },
  ["scope", "before"],
  { scope: "archived", before: "2026-10-01T00:00:00Z", states: ["succeeded"], rehearsal: false, limit: 100 },
  (value) => {
    const problem = instantProblem(value["before"] as string);
    if (problem !== undefined) return problem;
    const states = value["states"] as string[] | undefined;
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
  const empty = (extra: Payload): Payload => ({ scope: input.scope, before: input.before, entries: [], windowComplete: false, ...extra });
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
  const reply = await hubCall({ socket: target.socket, method: "GET", route: `/v1/submissions?${query}`, timeoutMs: waitMs(ctx, DEFAULT_HUB_REQUEST_TIMEOUT_MS), ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}) });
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
  let skipped = 0;
  const found: { sortAt: number; entry: Payload }[] = [];
  if (input.scope === "live") {
    for (const item of reply.body["submissions"]) {
      if (!isRecord(item) || typeof item["id"] !== "string" || typeof item["runId"] !== "string" || typeof item["state"] !== "string" || typeof item["updatedAt"] !== "string" || !Number.isFinite(instant(item["updatedAt"]))) {
        skipped += 1;
        continue;
      }
      if (!wanted.includes(item["state"]) || !(instant(item["updatedAt"]) < before)) continue;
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
      if (!wanted.includes(item["state"]) || !(instant(item["archivedAt"]) < before)) continue;
      const graph = stringOf(item["graph"]);
      const rehearsal = item["rehearsal"] !== undefined;
      if (!graphOk(graph) || !rehearsalOk(rehearsal)) continue;
      found.push({
        sortAt: instant(item["archivedAt"]),
        entry: { id: item["id"], runId: item["runId"], archivedAt: item["archivedAt"], state: item["state"], ...(graph !== undefined ? { graph: clip(graph, 100) } : {}), rehearsal },
      });
    }
  }
  // The hub answers newest first; a cleanup wants the oldest.
  found.sort((a, b) => a.sortAt - b.sortAt || String(a.entry["id"]).localeCompare(String(b.entry["id"])));
  const matched = found.length;
  const limit = input.limit ?? DEFAULT_INVENTORY_LIMIT;
  const limited = found.slice(0, limit).map((row) => row.entry);
  const base: Payload = {
    observedAt: at,
    hub: { reachable: true },
    scope: input.scope,
    before: input.before,
    windowComplete,
    hubWindow: { ...(hubMatched !== undefined ? { matched: hubMatched } : {}), returned: returnedRows },
    ...(skipped > 0 ? { skipped } : {}),
  };
  const fitted = fitLists(base, { entries: limited });
  const returned = (fitted["entries"] as unknown[]).length;
  delete fitted["truncated"];
  const payload: Payload = { ...fitted, counts: { matched, returned } };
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
    if (!reply.ok && (reply.status === undefined || reply.status < 400)) {
      hub = finding(reply);
      break;
    }
    if (!reply.ok) {
      items.push({ id, outcome: "refused", status: reply.status, reason: reply.problem.replace(/^hub answered \d+(: )?/, "") || reply.problem });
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

export const executors = [hubHealth, dockerHealth, diskUsage, dockerList, runInventory, hubPurgePreview, record];
