// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The read-only diagnostic executor, `graphloom.diagnose/run`
 * (docs/design-typescript-core.md §6, "Read-only diagnostics").
 *
 * The supervisor runs confined, with no Docker socket and no `kubectl` that
 * reaches a cluster, so it cannot read why a check that runs a kind cluster
 * failed. Docker socket access is root-equivalent, so it gets neither the
 * socket nor a shell. Instead it dispatches this job, which GraphLoom runs in
 * the launch process, unconfined, where Docker is reachable, and which runs
 * only a fixed allowlist, never a command line it was given:
 *
 * - `kubectl get|describe|logs` against a kubeconfig the run itself wrote
 *   (a file under the run's state directory or worktree) whose clusters are
 *   on this machine's loopback and whose users carry inline credentials only
 *   (no `exec` or `auth-provider` plugin, no file paths), so the run's own
 *   code cannot make `kubectl` run anything or reach another cluster;
 * - `docker ps|inspect|logs|images` of the run's own containers and their
 *   images: a container GraphLoom labelled with the run's id, a node of a kind
 *   cluster whose own API endpoint (the loopback port Docker says the cluster
 *   publishes) accepts the run's kubeconfig credentials, or one that mounts a
 *   path inside the run's directories; never a container GraphLoom labelled
 *   for another run.
 *
 * Every argument is validated, every command has a timeout and bounded
 * output, and what it printed is recorded as the job's evidence. Anything
 * outside the allowlist is refused before the job runs; a target that is not
 * the run's own is refused when it runs, as evidence that says so.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BUILTIN_DIAGNOSE_EXECUTOR_ID, defineExecutor, holdDirBelow, writeNewFileIn, type HeldDir, type ExecutorContext, type ExecutorDefinition, type ExecutorInputShape } from "@graphloom/sdk";

export const DIAGNOSE_EXECUTOR_VERSION = "1";

/** Longest a diagnostic command may run. */
export const DIAGNOSE_COMMAND_TIMEOUT_MS = 30_000;
/** Most bytes of a command's output read before it is cut. */
const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;
/** Most bytes of stdout and stderr the evidence keeps (their tails). */
export const MAX_STDOUT_TAIL_BYTES = 32 * 1024;
export const MAX_STDERR_TAIL_BYTES = 8 * 1024;
/** Most log lines one `logs` asks for, and its default. */
export const MAX_LOG_TAIL = 5000;
const DEFAULT_LOG_TAIL = 500;
/** How far kubeconfig discovery looks below each run directory, and how many entries it reads at most. */
const DISCOVERY_DEPTH = 6;
const DISCOVERY_ENTRIES = 20_000;
const MAX_LISTED_KUBECONFIGS = 16;

/** The runner's label on every container it starts (packages/runner/src/sandbox-docker.ts). */
const RUN_LABEL = "graphloom.run";
/** kind's label on the node containers of a cluster. */
const KIND_CLUSTER_LABEL = "io.x-k8s.kind.cluster";

const KUBECTL_VERBS = ["get", "describe", "logs"] as const;
const DOCKER_VERBS = ["ps", "inspect", "logs", "images"] as const;

const DNS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const OBJECT_NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;
const RESOURCE = /^[a-z][a-z0-9.-]{0,62}$/;
const RESOURCE_LIST = /^[a-z][a-z0-9.-]{0,62}(,[a-z][a-z0-9.-]{0,62}){0,7}$/;
const SELECTOR = /^[A-Za-z0-9._/=,!-]{1,256}$/;
const CONTEXT = /^[A-Za-z0-9._@:/-]{1,128}$/;
const DOCKER_TARGET = /^[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,254}$/;
/** Resources whose content is a credential: never read, even in the run's own cluster. */
const SECRET_RESOURCES = new Set(["secret", "secrets"]);

export interface DiagnoseInput {
  tool: "kubectl" | "docker" | "inventory";
  verb?: string;
  /** kubectl: a kubeconfig path, absolute or relative to the run's state directory; default the only one the run has. */
  kubeconfig?: string;
  context?: string;
  namespace?: string;
  allNamespaces?: boolean;
  /** kubectl: the resource type (`pods`, `jobs,pods` for get; one type for describe; `job`, `deployment` before `name` for logs). */
  resource?: string;
  name?: string;
  selector?: string;
  output?: "wide" | "yaml" | "json";
  container?: string;
  allContainers?: boolean;
  previous?: boolean;
  /** logs: the last lines to show (default 500, at most 5000). */
  tail?: number;
  /** docker inspect/logs: a container (id or name) or, for inspect, an image (id or tag) of the run's own. */
  target?: string;
}

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["tool"],
  properties: {
    tool: { type: "string", enum: ["kubectl", "docker", "inventory"], description: "inventory lists the run's kubeconfigs, containers and images; kubectl and docker run one allowlisted verb." },
    verb: { type: "string", description: "kubectl: get | describe | logs. docker: ps | inspect | logs | images." },
    kubeconfig: { type: "string", description: "A kubeconfig the run wrote (inventory lists them); default the only one." },
    context: { type: "string" },
    namespace: { type: "string" },
    allNamespaces: { type: "boolean" },
    resource: { type: "string", description: "get: types, comma-separated (pods,jobs); describe: one type; logs: job, deployment, ... before name. Never secrets." },
    name: { type: "string" },
    selector: { type: "string", description: "A label selector, no spaces (app=x,tier!=y)." },
    output: { type: "string", enum: ["wide", "yaml", "json"] },
    container: { type: "string" },
    allContainers: { type: "boolean" },
    previous: { type: "boolean" },
    tail: { type: "integer", minimum: 1, maximum: MAX_LOG_TAIL },
    target: { type: "string", description: "docker inspect | logs: a container id or name (inspect: or an image) of the run's own." },
  },
};

export const DIAGNOSE_INPUT_SHAPE: ExecutorInputShape = {
  schema: SCHEMA,
  example: { tool: "kubectl", verb: "get", resource: "jobs,pods", allNamespaces: true, output: "wide" },
};

const KNOWN_KEYS = new Set(Object.keys(SCHEMA.properties));

/** Why `value` is not an allowlisted diagnostic request, or undefined. */
export function diagnoseInputProblem(value: unknown): string | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return "input must be an object";
  const input = value as Record<string, unknown>;
  for (const key of Object.keys(input)) if (!KNOWN_KEYS.has(key)) return `${key}: unknown property`;
  const string = (key: string, pattern: RegExp, what: string): string | undefined => {
    const v = input[key];
    if (v === undefined) return undefined;
    return typeof v === "string" && pattern.test(v) ? undefined : `${key} must be ${what}`;
  };
  const flag = (key: string): string | undefined => (input[key] === undefined || typeof input[key] === "boolean" ? undefined : `${key} must be a boolean`);
  const only = (allowed: string[]): string | undefined => {
    const extra = Object.keys(input).find((k) => k !== "tool" && k !== "verb" && !allowed.includes(k));
    return extra !== undefined ? `${extra} does not apply to ${String(input.tool)}${input.verb !== undefined ? ` ${String(input.verb)}` : ""}` : undefined;
  };
  const tool = input.tool;
  if (tool === "inventory") {
    if (input.verb !== undefined) return "inventory takes no verb";
    return only([]);
  }
  if (tool === "kubectl") {
    const verb = input.verb;
    if (typeof verb !== "string" || !(KUBECTL_VERBS as readonly string[]).includes(verb)) return `kubectl verb must be one of ${KUBECTL_VERBS.join(", ")}`;
    const kubeconfig = input.kubeconfig;
    if (kubeconfig !== undefined && (typeof kubeconfig !== "string" || kubeconfig === "" || kubeconfig.length > 4096 || kubeconfig.includes("\0"))) return "kubeconfig must be a path";
    const common =
      string("context", CONTEXT, "a context name") ??
      string("namespace", DNS_LABEL, "a namespace name") ??
      flag("allNamespaces") ??
      (input.namespace !== undefined && input.allNamespaces === true ? "namespace and allNamespaces exclude each other" : undefined);
    if (common !== undefined) return common;
    const tail = input.tail;
    if (tail !== undefined && (typeof tail !== "number" || !Number.isInteger(tail) || tail < 1 || tail > MAX_LOG_TAIL)) return `tail must be an integer from 1 to ${MAX_LOG_TAIL}`;
    if (verb === "get") {
      const problem = only(["kubeconfig", "context", "namespace", "allNamespaces", "resource", "name", "selector", "output"]) ??
        string("resource", RESOURCE_LIST, "resource types, comma-separated (pods,jobs)") ??
        string("name", OBJECT_NAME, "an object name") ??
        string("selector", SELECTOR, "a label selector without spaces") ??
        (input.output !== undefined && !["wide", "yaml", "json"].includes(input.output as string) ? "output must be wide, yaml or json" : undefined);
      if (problem !== undefined) return problem;
      if (typeof input.resource !== "string") return "kubectl get needs resource";
      if (input.name !== undefined && (input.resource as string).includes(",")) return "name needs a single resource type";
      return secretProblem(input.resource as string);
    }
    if (verb === "describe") {
      const problem = only(["kubeconfig", "context", "namespace", "allNamespaces", "resource", "name", "selector"]) ??
        string("resource", RESOURCE, "one resource type") ??
        string("name", OBJECT_NAME, "an object name") ??
        string("selector", SELECTOR, "a label selector without spaces");
      if (problem !== undefined) return problem;
      if (typeof input.resource !== "string") return "kubectl describe needs resource";
      return secretProblem(input.resource as string);
    }
    // logs
    const problem = only(["kubeconfig", "context", "namespace", "resource", "name", "selector", "container", "allContainers", "previous", "tail"]) ??
      string("resource", RESOURCE, "one resource type (job, deployment, ...)") ??
      string("name", OBJECT_NAME, "a pod (or the resource's) name") ??
      string("selector", SELECTOR, "a label selector without spaces") ??
      string("container", DNS_LABEL, "a container name") ??
      flag("allContainers") ??
      flag("previous");
    if (problem !== undefined) return problem;
    if ((input.name === undefined) === (input.selector === undefined)) return "kubectl logs needs a name or a selector, not both";
    if (input.resource !== undefined && input.name === undefined) return "resource needs a name";
    if (input.resource !== undefined) return secretProblem(input.resource as string);
    return undefined;
  }
  if (tool === "docker") {
    const verb = input.verb;
    if (typeof verb !== "string" || !(DOCKER_VERBS as readonly string[]).includes(verb)) return `docker verb must be one of ${DOCKER_VERBS.join(", ")}`;
    if (verb === "ps" || verb === "images") return only([]);
    const problem = only(verb === "logs" ? ["target", "tail"] : ["target"]) ?? string("target", DOCKER_TARGET, "a container or image id or name");
    if (problem !== undefined) return problem;
    if (typeof input.target !== "string") return `docker ${verb} needs target`;
    const tail = input.tail;
    if (tail !== undefined && (typeof tail !== "number" || !Number.isInteger(tail) || tail < 1 || tail > MAX_LOG_TAIL)) return `tail must be an integer from 1 to ${MAX_LOG_TAIL}`;
    return undefined;
  }
  return "tool must be kubectl, docker or inventory";
}

function secretProblem(resource: string): string | undefined {
  const named = resource.split(",").find((r) => SECRET_RESOURCES.has(r.split(".")[0]!));
  return named !== undefined ? `${named}: secrets are never read` : undefined;
}

/** What running one program returned, its output bounded. */
export interface ExecResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  /** The program is not installed (ENOENT). */
  missing?: boolean;
}

export type DiagnoseExec = (file: string, args: readonly string[], options: { env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal }) => Promise<ExecResult>;

/** Run a program without a shell, with a timeout and bounded output. */
export const execBounded: DiagnoseExec = (file, args, options) =>
  new Promise((resolve) => {
    execFile(
      file,
      [...args],
      {
        env: options.env,
        timeout: options.timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: MAX_CAPTURE_BYTES,
        encoding: "utf8",
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      },
      (err, stdout, stderr) => {
        if (err === null) {
          resolve({ exitCode: 0, signal: null, timedOut: false, stdout, stderr });
          return;
        }
        const e = err as NodeJS.ErrnoException & { code?: unknown; killed?: boolean; signal?: string | null };
        if (e.code === "ENOENT") {
          resolve({ exitCode: null, signal: null, timedOut: false, stdout: "", stderr: "", missing: true });
          return;
        }
        const cut = e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
        resolve({
          exitCode: typeof e.code === "number" ? e.code : null,
          signal: e.signal ?? null,
          timedOut: e.killed === true && !cut,
          stdout: String(stdout ?? ""),
          stderr: `${String(stderr ?? "")}${cut ? `\n[output cut at ${MAX_CAPTURE_BYTES} bytes]` : ""}`,
        });
      },
    );
  });

function tail(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return { text, truncated: false };
  return { text: bytes.subarray(bytes.length - maxBytes).toString("utf8"), truncated: true };
}

// ---------------------------------------------------------------------------
// The run's own directories, kubeconfigs, containers and images

/** The run's directories: its state directory (checkouts, scratch, artifacts) and its worktree, resolved. */
export async function runRoots(ctx: Pick<ExecutorContext, "worktreePath" | "artifactDir">): Promise<string[]> {
  const roots = [path.dirname(ctx.artifactDir), ctx.worktreePath];
  const resolved: string[] = [];
  for (const root of roots) {
    try {
      resolved.push(await realpath(root));
    } catch {
      // A directory that is gone holds nothing of the run's.
    }
  }
  return [...new Set(resolved)];
}

function inside(roots: readonly string[], file: string): boolean {
  return roots.some((root) => {
    const rel = path.relative(root, file);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  });
}

function kubeconfigName(file: string): boolean {
  const base = path.basename(file);
  return base === "kubeconfig" || base.endsWith(".kubeconfig") || /^kubeconfig[-._][A-Za-z0-9._-]*$/.test(base) || (base === "config" && path.basename(path.dirname(file)) === ".kube");
}

/** Kubeconfig files the run wrote, found by name under its directories (bounded; symbolic links are not followed). */
export async function discoverKubeconfigs(roots: readonly string[]): Promise<string[]> {
  const found: string[] = [];
  let budget = DISCOVERY_ENTRIES;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > DISCOVERY_DEPTH || budget <= 0 || found.length >= MAX_LISTED_KUBECONFIGS) return;
    let entries: import("node:fs").Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (budget-- <= 0 || found.length >= MAX_LISTED_KUBECONFIGS) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "evidence" || entry.name === "agent-sessions") continue;
        await walk(full, depth + 1);
      } else if (entry.isFile() && kubeconfigName(full)) {
        found.push(full);
      }
    }
  };
  for (const root of roots) await walk(root, 0);
  return found.sort();
}

interface Kubeconfig {
  path: string;
  /** The clusters it names, and the kind cluster names among them (`kind-<name>`). */
  clusters: string[];
  kindClusters: string[];
  contexts: string[];
  /** Each context's API server port on loopback (absent when its server names none). */
  /** Each context's API endpoint, `127.0.0.1:<port>` or `::1:<port>` (absent for `localhost`, which names either, or no port). */
  contextEndpoints: Record<string, string | undefined>;
  /** The checked configuration as kubectl printed it (JSON, which kubectl reads as a kubeconfig). */
  checked: string;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const CLUSTER_KEYS = new Set(["server", "certificate-authority-data", "insecure-skip-tls-verify", "tls-server-name", "extensions"]);
const USER_KEYS = new Set(["client-certificate-data", "client-key-data", "token", "username", "password", "extensions"]);

/**
 * Read a kubeconfig through `kubectl config view` (which runs no credential
 * plugin) and check it may be used: every cluster on loopback, every user with
 * inline credentials only. Returns what it names, or why it is refused.
 */
async function readKubeconfig(file: string, exec: DiagnoseExec, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<Kubeconfig | { refused: string }> {
  const viewed = await exec("kubectl", ["config", "view", "--raw", "-o", "json", "--kubeconfig", file], {
    env: { ...env, KUBECONFIG: file },
    timeoutMs: DIAGNOSE_COMMAND_TIMEOUT_MS,
    ...(signal !== undefined ? { signal } : {}),
  });
  if (viewed.missing === true) return { refused: "kubectl is not installed on this machine" };
  if (viewed.exitCode !== 0) return { refused: `kubectl could not read it: ${tail(viewed.stderr.trim(), 500).text}` };
  let config: { clusters?: unknown; users?: unknown; contexts?: unknown };
  try {
    config = JSON.parse(viewed.stdout) as typeof config;
  } catch {
    return { refused: "kubectl config view did not print JSON" };
  }
  const list = (v: unknown): Array<Record<string, unknown>> => (Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => x !== null && typeof x === "object") : []);
  const clusters: string[] = [];
  const clusterEndpoints: Record<string, string | undefined> = {};
  for (const entry of list(config.clusters)) {
    const name = String(entry.name ?? "");
    const cluster = (entry.cluster ?? {}) as Record<string, unknown>;
    const unknown = Object.keys(cluster).find((k) => !CLUSTER_KEYS.has(k));
    if (unknown !== undefined) return { refused: `cluster ${name} sets ${unknown}, which a diagnostic kubeconfig may not` };
    let url: URL;
    try {
      url = new URL(String(cluster.server ?? ""));
    } catch {
      return { refused: `cluster ${name} has no server URL` };
    }
    if (url.protocol !== "https:" || !LOOPBACK_HOSTS.has(url.hostname)) {
      return { refused: `cluster ${name} is at ${url.protocol}//${url.host}, not on this machine's loopback: only the run's own local cluster is read` };
    }
    clusters.push(name);
    const host = url.hostname === "127.0.0.1" ? "127.0.0.1" : url.hostname === "[::1]" || url.hostname === "::1" ? "::1" : undefined;
    clusterEndpoints[name] = host !== undefined && url.port !== "" ? `${host}:${Number(url.port)}` : undefined;
  }
  for (const entry of list(config.users)) {
    const user = (entry.user ?? {}) as Record<string, unknown>;
    const unknown = Object.keys(user).find((k) => !USER_KEYS.has(k));
    if (unknown !== undefined) return { refused: `user ${String(entry.name ?? "")} sets ${unknown}: only inline credentials are allowed (no exec or auth-provider plugin, no files)` };
  }
  if (clusters.length === 0) return { refused: "it names no cluster" };
  const contexts = list(config.contexts).map((c) => String(c.name ?? ""));
  const contextEndpoints: Record<string, string | undefined> = {};
  for (const c of list(config.contexts)) {
    const cluster = String(((c.context ?? {}) as { cluster?: unknown }).cluster ?? "");
    contextEndpoints[String(c.name ?? "")] = Object.hasOwn(clusterEndpoints, cluster) ? clusterEndpoints[cluster] : undefined;
  }
  const kindClusters = [...clusters, ...contexts].filter((n) => n.startsWith("kind-")).map((n) => n.slice("kind-".length));
  return { path: file, clusters, kindClusters: [...new Set(kindClusters)], contexts, contextEndpoints, checked: viewed.stdout };
}

interface DockerContainer {
  id: string;
  name: string;
  image: string;
  imageId: string;
  state: string;
  why: string;
}

/**
 * The loopback endpoints (`127.0.0.1:<port>`, `::1:<port>`) each kind cluster's API server is published on, read
 * from Docker (kind publishes it to 6443/tcp). A binding to all IPv4 addresses covers 127.0.0.1 only, and one to
 * all IPv6 addresses ::1 only: the other family's loopback at the same port can be another process's listener.
 */
function kindApiEndpoints(records: ReadonlyArray<Record<string, unknown>>): Map<string, Set<string>> {
  const endpoints = new Map<string, Set<string>>();
  for (const r of records) {
    const cluster = ((r.Config ?? {}) as { Labels?: Record<string, string> | null }).Labels?.[KIND_CLUSTER_LABEL];
    if (cluster === undefined) continue;
    const bindings = ((r.NetworkSettings ?? {}) as { Ports?: Record<string, Array<{ HostIp?: string; HostPort?: string }> | null> }).Ports?.["6443/tcp"] ?? [];
    for (const b of bindings ?? []) {
      const ip = b.HostIp ?? "";
      const host = ip === "127.0.0.1" || ip === "0.0.0.0" || ip === "" ? "127.0.0.1" : ip === "::1" || ip === "::" ? "::1" : undefined;
      const port = Number(b.HostPort);
      if (host !== undefined && Number.isInteger(port) && port > 0) endpoints.set(cluster, (endpoints.get(cluster) ?? new Set()).add(`${host}:${port}`));
    }
  }
  return endpoints;
}

/**
 * The kind clusters the run's own kubeconfig opens: a `kind-<cluster>` context whose server is exactly the loopback
 * address and port Docker says that cluster's API server is published on (an endpoint only its container holds), and whose
 * credentials that server accepts (`kubectl get nodes`). A kubeconfig the run wrote proves nothing by naming a
 * cluster, a context or a port; it proves ownership only by working against the cluster's own endpoint.
 */
async function authenticatedKindClusters(
  kubeconfigs: readonly Kubeconfig[],
  apiEndpoints: Map<string, Set<string>>,
  exec: DiagnoseExec,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<Set<string>> {
  const opened = new Set<string>();
  const candidates = kubeconfigs.flatMap((config, i) =>
    Object.entries(config.contextEndpoints)
      .filter(([context, endpoint]) => context.startsWith("kind-") && endpoint !== undefined && apiEndpoints.get(context.slice("kind-".length))?.has(endpoint) === true)
      .map(([context]) => ({ i, context })),
  );
  if (candidates.length === 0) return opened;
  const dir = await mkdtemp(path.join(os.tmpdir(), "graphloom-diagnose-"));
  try {
    for (const { i, context } of candidates) {
      const checked = path.join(dir, `kubeconfig-${i}.json`);
      await writeFile(checked, kubeconfigs[i]!.checked, { mode: 0o600 });
      const ran = await exec(
        "kubectl",
        ["get", "nodes", "--output", "name", "--context", context, "--kubeconfig", checked, "--cache-dir", path.join(dir, "cache"), "--request-timeout=10s"],
        { env: { ...env, KUBECONFIG: checked }, timeoutMs: DIAGNOSE_COMMAND_TIMEOUT_MS, ...(signal !== undefined ? { signal } : {}) },
      );
      if (ran.exitCode === 0) opened.add(context.slice("kind-".length));
    }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
  return opened;
}

/** Inspect every container Docker knows, and keep the run's own, with why each is the run's. */
async function runContainers(
  runId: string,
  roots: readonly string[],
  kubeconfigs: readonly Kubeconfig[],
  exec: DiagnoseExec,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<{ containers: DockerContainer[] } | { unavailable: string }> {
  const opts = { env, timeoutMs: DIAGNOSE_COMMAND_TIMEOUT_MS, ...(signal !== undefined ? { signal } : {}) };
  const listed = await exec("docker", ["ps", "-aq", "--no-trunc"], opts);
  if (listed.missing === true) return { unavailable: "docker is not installed on this machine" };
  if (listed.exitCode !== 0) return { unavailable: `docker ps failed: ${tail(listed.stderr.trim(), 500).text}` };
  const ids = listed.stdout.split(/\s+/).filter((id) => /^[0-9a-f]{12,64}$/.test(id));
  if (ids.length === 0) return { containers: [] };
  const inspected = await exec("docker", ["inspect", "--type", "container", ...ids.slice(0, 500)], opts);
  if (inspected.exitCode !== 0 && inspected.stdout.trim() === "") return { unavailable: `docker inspect failed: ${tail(inspected.stderr.trim(), 500).text}` };
  let records: Array<Record<string, unknown>>;
  try {
    records = JSON.parse(inspected.stdout) as Array<Record<string, unknown>>;
  } catch {
    return { unavailable: "docker inspect did not print JSON" };
  }
  const list = Array.isArray(records) ? records : [];
  const kindClusters = await authenticatedKindClusters(kubeconfigs, kindApiEndpoints(list), exec, env, signal);
  const containers: DockerContainer[] = [];
  for (const r of list) {
    const config = (r.Config ?? {}) as { Labels?: Record<string, string> | null; Image?: string };
    const labels = config.Labels ?? {};
    const mounts = Array.isArray(r.Mounts) ? (r.Mounts as Array<{ Source?: unknown }>) : [];
    const name = String(r.Name ?? "").replace(/^\//, "");
    // Another run's container (GraphLoom labelled it) is never this run's, whatever else it matches.
    if (labels[RUN_LABEL] !== undefined && labels[RUN_LABEL] !== runId) continue;
    const cluster = labels[KIND_CLUSTER_LABEL];
    let why: string | undefined;
    if (labels[RUN_LABEL] === runId) why = `label ${RUN_LABEL}=${runId}`;
    else if (cluster !== undefined && kindClusters.has(cluster)) why = `node of kind cluster ${cluster}, whose API server accepts the run's kubeconfig`;
    else {
      const source = mounts.map((m) => (typeof m.Source === "string" ? m.Source : "")).find((s) => s !== "" && inside(roots, s));
      if (source !== undefined) why = `mounts ${source}, inside the run's directories`;
    }
    if (why === undefined) continue;
    const state = (r.State ?? {}) as { Status?: string };
    containers.push({
      id: String(r.Id ?? ""),
      name,
      image: String(config.Image ?? ""),
      imageId: String(r.Image ?? ""),
      state: String(state.Status ?? ""),
      why,
    });
  }
  return { containers };
}

// ---------------------------------------------------------------------------
// The executor

type Output = {
  status: "ok" | "failed";
  summary: string;
  evidence?: Array<{ kind: "other"; payload: { diagnose: Record<string, unknown> } }>;
};

function result(summary: string, diagnose: Record<string, unknown>): Output {
  return { status: "ok", summary: summary.slice(0, 1000), evidence: [{ kind: "other", payload: { diagnose } }] };
}

/** A request the run's own resources do not answer: recorded, not a failure of the job. */
function refused(input: DiagnoseInput, reason: string, extra: Record<string, unknown> = {}): Output {
  return result(`refused: ${reason}`, { tool: input.tool, ...(input.verb !== undefined ? { verb: input.verb } : {}), refused: reason, ...extra });
}

/**
 * Keep a command's whole output (as read, at most MAX_CAPTURE_BYTES each) in the run's artifacts, cited the way
 * a command job cites its kept files (`artifacts: { dir, files: [{ path, bytes, sha256 }] }`), so the supervisor
 * reads past the evidence's tails with `read_artifact`.
 */
async function keepOutput(ctx: Pick<ExecutorContext, "artifactDir" | "operationId">, ran: ExecResult): Promise<Record<string, unknown>> {
  const outputs = [["stdout.txt", ran.stdout], ["stderr.txt", ran.stderr]].filter(([, text]) => text !== "") as Array<[string, string]>;
  if (outputs.length === 0) return {};
  // Under the run's state directory, which no job may write (unlike its artifact directory, which confined jobs
  // write): `<run state>/diagnose/<operation>/`, every component opened without following a link, every file new.
  const stateDir = path.dirname(ctx.artifactDir);
  const dir = path.join(stateDir, "diagnose", ctx.operationId);
  let held: HeldDir | undefined;
  try {
    held = await holdDirBelow(stateDir, ["diagnose", ctx.operationId], { create: true });
    const files = [];
    for (const [name, text] of outputs) {
      const bytes = Buffer.from(text, "utf8");
      await writeNewFileIn(held, name, bytes);
      files.push({ path: name, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
    }
    return { artifacts: { dir, files } };
  } catch (err) {
    return { artifacts: { dir, files: [], unreadable: err instanceof Error ? err.message : String(err) } };
  } finally {
    await held?.close();
  }
}

async function commandResult(
  ctx: Pick<ExecutorContext, "artifactDir" | "operationId">,
  input: DiagnoseInput,
  program: string,
  args: readonly string[],
  ran: ExecResult,
  durationMs: number,
  extra: Record<string, unknown> = {},
): Promise<Output> {
  const kept = await keepOutput(ctx, ran);
  const out = tail(ran.stdout, MAX_STDOUT_TAIL_BYTES);
  const err = tail(ran.stderr, MAX_STDERR_TAIL_BYTES);
  const outcome = ran.timedOut ? `timed out after ${DIAGNOSE_COMMAND_TIMEOUT_MS} ms` : ran.exitCode === 0 ? "exit 0" : `exit ${ran.exitCode ?? ran.signal ?? "?"}`;
  return result(`${program} ${input.verb ?? ""}: ${outcome}`, {
    tool: input.tool,
    verb: input.verb,
    argv: [program, ...args],
    exitCode: ran.exitCode,
    signal: ran.signal,
    timedOut: ran.timedOut,
    durationMs,
    ...kept,
    stdoutTail: out.text,
    stderrTail: err.text,
    ...(out.truncated || err.truncated ? { truncated: { stdout: out.truncated, stderr: err.truncated } } : {}),
    ...extra,
  });
}

export interface DiagnoseOptions {
  /** Runs `kubectl` and `docker`; default `execBounded` (tests stub it). */
  exec?: DiagnoseExec;
  /** The environment the programs see; default the process's. */
  env?: NodeJS.ProcessEnv;
}

export function createDiagnoseExecutor(options: DiagnoseOptions = {}): ExecutorDefinition {
  const exec = options.exec ?? execBounded;
  const baseEnv = (): NodeJS.ProcessEnv => {
    const { KUBECONFIG: _k, ...env } = options.env ?? process.env;
    void _k;
    return env;
  };
  return defineExecutor<DiagnoseInput, Output>({
    id: BUILTIN_DIAGNOSE_EXECUTOR_ID,
    version: DIAGNOSE_EXECUTOR_VERSION,
    effect: "read",
    inputSchema: (value): value is DiagnoseInput => diagnoseInputProblem(value) === undefined,
    inputProblem: diagnoseInputProblem,
    inputShape: DIAGNOSE_INPUT_SHAPE,
    async execute(input, ctx) {
      const env = baseEnv();
      const signal = ctx.signal;
      const roots = await runRoots(ctx);
      const discovered = await discoverKubeconfigs(roots);
      const readAll = async (): Promise<{ usable: Kubeconfig[]; unusable: Array<{ path: string; refused: string }> }> => {
        const usable: Kubeconfig[] = [];
        const unusable: Array<{ path: string; refused: string }> = [];
        for (const file of discovered) {
          const read = await readKubeconfig(file, exec, env, signal);
          if ("refused" in read) unusable.push({ path: file, refused: read.refused });
          else usable.push(read);
        }
        return { usable, unusable };
      };

      if (input.tool === "inventory") {
        const { usable, unusable } = await readAll();
        const owned = await runContainers(ctx.runId, roots, usable, exec, env, signal);
        const containers = "containers" in owned ? owned.containers : [];
        const images = [...new Set(containers.map((c) => c.imageId).filter((i) => i !== ""))];
        return result(
          `${usable.length} usable kubeconfig(s), ${containers.length} container(s) and ${images.length} image(s) of the run${"unavailable" in owned ? ` (${owned.unavailable})` : ""}`,
          {
            tool: "inventory",
            roots,
            kubeconfigs: usable.map((k) => ({ path: k.path, clusters: k.clusters, contexts: k.contexts })),
            ...(unusable.length > 0 ? { unusableKubeconfigs: unusable } : {}),
            containers,
            images,
            ...("unavailable" in owned ? { docker: owned.unavailable } : {}),
          },
        );
      }

      if (input.tool === "kubectl") {
        let file: string | undefined;
        if (input.kubeconfig !== undefined) {
          const named = path.isAbsolute(input.kubeconfig) ? input.kubeconfig : path.join(path.dirname(ctx.artifactDir), input.kubeconfig);
          try {
            const stat = await lstat(named);
            if (!stat.isFile()) return refused(input, `${input.kubeconfig} is not a regular file`);
            file = await realpath(named);
          } catch {
            return refused(input, `${input.kubeconfig} does not exist`);
          }
          if (!inside(roots, file)) return refused(input, `${input.kubeconfig} is not inside the run's directories (${roots.join(", ")})`);
        } else if (discovered.length === 1) {
          file = discovered[0]!;
        } else {
          return refused(
            input,
            discovered.length === 0
              ? "the run has no kubeconfig (none under its directories): its cluster is gone or was never created"
              : "the run has several kubeconfigs: name one with kubeconfig",
            { kubeconfigs: discovered },
          );
        }
        const config = await readKubeconfig(file, exec, env, signal);
        if ("refused" in config) return refused(input, `${file}: ${config.refused}`);
        if (input.context !== undefined && !config.contexts.includes(input.context)) return refused(input, `context ${input.context} is not in ${file} (${config.contexts.join(", ")})`);
        const cache = await mkdtemp(path.join(os.tmpdir(), "graphloom-diagnose-"));
        try {
          // kubectl reads the configuration that was checked, never the run's file again.
          const checked = path.join(cache, "kubeconfig.json");
          await writeFile(checked, config.checked, { mode: 0o600 });
          const args = [input.verb!, ...kubectlArgs(input), "--kubeconfig", checked, "--cache-dir", path.join(cache, "cache"), "--request-timeout=20s"];
          const started = Date.now();
          const ran = await exec("kubectl", args, { env: { ...env, KUBECONFIG: checked }, timeoutMs: DIAGNOSE_COMMAND_TIMEOUT_MS, ...(signal !== undefined ? { signal } : {}) });
          if (ran.missing === true) return refused(input, "kubectl is not installed on this machine");
          return await commandResult(ctx, input, "kubectl", args, ran, Date.now() - started, { kubeconfig: file });
        } finally {
          await rm(cache, { recursive: true, force: true }).catch(() => undefined);
        }
      }

      // docker
      const { usable } = await readAll();
      const owned = await runContainers(ctx.runId, roots, usable, exec, env, signal);
      if ("unavailable" in owned) return refused(input, owned.unavailable);
      const containers = owned.containers;
      const imageIds = [...new Set(containers.map((c) => c.imageId).filter((i) => /^sha256:[0-9a-f]{64}$/.test(i)))];
      const opts = { env, timeoutMs: DIAGNOSE_COMMAND_TIMEOUT_MS, ...(signal !== undefined ? { signal } : {}) };
      const run = async (args: string[], extra: Record<string, unknown> = {}): Promise<Output> => {
        const started = Date.now();
        const ran = await exec("docker", args, opts);
        return commandResult(ctx, input, "docker", args, ran, Date.now() - started, extra);
      };
      const ownership = containers.map((c) => ({ id: c.id.slice(0, 12), name: c.name, why: c.why }));
      if (input.verb === "ps") {
        if (containers.length === 0) return result("the run has no containers", { tool: "docker", verb: "ps", containers: [] });
        return run(["ps", "-a", "--no-trunc", ...containers.flatMap((c) => ["--filter", `id=${c.id}`])], { owned: ownership });
      }
      if (input.verb === "images") {
        if (imageIds.length === 0) return result("the run's containers use no image (or it has none)", { tool: "docker", verb: "images", images: [] });
        return run(["image", "inspect", "--format", "{{.Id}} {{join .RepoTags \",\"}} {{.Size}} {{.Created}}", ...imageIds]);
      }
      const target = input.target!;
      const container = containers.find((c) => c.name === target || (target.length >= 12 && c.id.startsWith(target)));
      if (input.verb === "logs") {
        if (container === undefined) return refused(input, `${target} is not a container of this run`, { owned: ownership });
        return run(["logs", "--timestamps", "--tail", String(input.tail ?? DEFAULT_LOG_TAIL), container.id], { container: { id: container.id.slice(0, 12), name: container.name, why: container.why } });
      }
      // inspect: a container of the run's, or the image of one.
      if (container !== undefined) return run(["inspect", "--type", "container", container.id], { container: { id: container.id.slice(0, 12), name: container.name, why: container.why } });
      const bare = target.startsWith("sha256:") ? target : `sha256:${target}`;
      const image =
        imageIds.find((id) => target.length >= 12 && id.startsWith(bare)) ??
        containers.find((c) => c.image === target && imageIds.includes(c.imageId))?.imageId;
      if (image === undefined) return refused(input, `${target} is not a container or image of this run`, { owned: ownership });
      return run(["image", "inspect", image], { image });
    },
  });
}

/** The allowlisted kubectl arguments after the verb, from validated input. */
function kubectlArgs(input: DiagnoseInput): string[] {
  const scope = input.allNamespaces === true ? ["--all-namespaces"] : input.namespace !== undefined ? ["--namespace", input.namespace] : [];
  const context = input.context !== undefined ? ["--context", input.context] : [];
  const selector = input.selector !== undefined ? ["--selector", input.selector] : [];
  if (input.verb === "logs") {
    const target = input.name !== undefined ? [input.resource !== undefined ? `${input.resource}/${input.name}` : input.name] : [];
    return [
      ...target,
      ...scope,
      ...context,
      ...selector,
      ...(input.container !== undefined ? ["--container", input.container] : []),
      ...(input.allContainers === true ? ["--all-containers"] : []),
      ...(input.previous === true ? ["--previous"] : []),
      "--timestamps",
      `--tail=${input.tail ?? DEFAULT_LOG_TAIL}`,
    ];
  }
  return [
    input.resource!,
    ...(input.name !== undefined ? [input.name] : []),
    ...scope,
    ...context,
    ...selector,
    ...(input.verb === "get" && input.output !== undefined ? ["--output", input.output] : []),
  ];
}
