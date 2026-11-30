// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { IntakeError } from "@graphloom/controller";
import { evaluate, replay, validInstant, DEFAULT_EVALUATE_LIMITS, type EvaluateDeps, type EvaluateOutcome, type Transcript } from "@graphloom/loop";
import { createChildPluginHost, type PluginHost } from "@graphloom/plugin-host";
import { LoopReplyError, validateLoopManifest, type LoopCandidatesInput, type LoopManifest } from "@graphloom/sdk";
import { hubPaths } from "./hub-config.js";
import { hubRequest } from "./hub-client.js";
import type { LoopAddReply, LoopRemoveReply, LoopStatusReply, LoopSummary } from "./hub-loops.js";
import { confinedHookLauncher, defaultConfinementProbe, type ConfinementProbe } from "./loop-confine.js";
import { createLoopReadHost, type LoopReadHost } from "./loop-read-host.js";
import { loadRunnerConfig, RUNNER_CONFIG_ENV, type RunnerConfig } from "./runner-config.js";
import { loadBundle, readProfile, Refused, resolveProfile, type Loaded } from "./task-new.js";

export const LOOP_USAGE = [
  "graphloom loop evaluate <graph> [--out <dir>] [--profile <name|path>] [--runner-config <path>] [--now <iso>] [--replay <transcript.json>] [--json]",
  "graphloom loop add <file> [--replace] [--socket <path>] [--json]",
  "graphloom loop list [--socket <path>] [--json]",
  "graphloom loop status <name> [--socket <path>] [--json]",
  "graphloom loop rm <name> [--socket <path>] [--json]",
];

/** Exit codes of `graphloom loop evaluate` (docs/design-loop.md section 14). */
export const LOOP_EXIT = {
  /** Candidates (possibly none), or a replay that reproduced. */
  ok: 0,
  /** The evaluator could not run: a usage error, a bundle that is not loopable, a missing runner config, or a replay that differs. */
  failed: 1,
  /** The hook refused the profile or usage. */
  refused: 2,
  /** A hook error, a malformed reply or an exceeded limit: no candidates this tick. */
  blocked: 3,
  /** A read asked to wait (rate limit): try again at `until`. */
  deferred: 4,
} as const;

/** The largest transcript `--replay` reads. */
export const MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024;

export interface LoopEvaluateOptions {
  graph: string;
  out?: string;
  profile?: string;
  runnerConfig?: string;
  now?: string;
  replay?: string;
  json?: boolean;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** One hook call's wall clock (ms); the evaluator's own limit. Default 10 s. */
  hookTimeoutMs?: number;
  /**
   * Why this machine cannot confine the hook child, or undefined when it can. Tests inject a failing probe; whatever it
   * says, a hook is never run unconfined: the answer can only refuse.
   */
  confinementProbe?: ConfinementProbe;
  /** Where signals are heard and how the process leaves on one; the process's own by default (tests inject). */
  signals?: SignalSource;
}

/** The part of `process` the evaluator listens to a stop signal on. */
export interface SignalSource {
  on(signal: "SIGTERM" | "SIGINT", handler: () => void): unknown;
  off(signal: "SIGTERM" | "SIGINT", handler: () => void): unknown;
  exit(code: number): void;
}

/**
 * Close what is running when the CLI is told to stop (SIGTERM, SIGINT), then exit with the conventional 128 + signal.
 * Returns the function that removes the handlers. The hook's sandbox also ends with its parent, but the read host's
 * scratch directory is the CLI's own to remove.
 */
export function closeOnSignal(close: () => Promise<void>, source: SignalSource = process): () => void {
  let stopping = false;
  const handlers = new Map<"SIGTERM" | "SIGINT", () => void>();
  for (const [signal, code] of [["SIGTERM", 143], ["SIGINT", 130]] as const) {
    const handler = () => {
      if (stopping) return;
      stopping = true;
      void close().catch(() => undefined).finally(() => source.exit(code));
    };
    handlers.set(signal, handler);
    source.on(signal, handler);
  }
  return () => {
    for (const [signal, handler] of handlers) source.off(signal, handler);
  };
}

export function parseLoopEvaluateArgs(argv: string[]): { options: LoopEvaluateOptions; error?: string } {
  const [graph, ...rest] = argv;
  const options: LoopEvaluateOptions = { graph: graph ?? "" };
  if (graph === undefined || graph.startsWith("-")) return { options, error: "loop evaluate needs a graph id" };
  const valued = new Set(["--out", "--profile", "--runner-config", "--now", "--replay"]);
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]!;
    const eq = token.startsWith("--") ? token.indexOf("=") : -1;
    const name = eq > 0 ? token.slice(0, eq) : token;
    if (valued.has(name)) {
      const value = eq > 0 ? token.slice(eq + 1) : rest[(i += 1)];
      if (value === undefined || value === "" || (eq < 0 && value.startsWith("--"))) return { options, error: `${name} needs a value` };
      if (name === "--out") options.out = value;
      else if (name === "--profile") options.profile = value;
      else if (name === "--runner-config") options.runnerConfig = value;
      else if (name === "--now") options.now = value;
      else options.replay = value;
    } else if (token === "--json") {
      options.json = true;
    } else {
      return { options, error: `unknown argument ${JSON.stringify(token)}` };
    }
  }
  if (options.now !== undefined && !validInstant(options.now)) return { options, error: nowError(options.now) };
  return { options };
}

function nowError(value: string): string {
  return `--now must be a UTC instant ending in Z, such as 2026-03-04T05:06:07Z, got ${JSON.stringify(value)}`;
}

const LOOP_HELP = [
  "graphloom loop: keep a graph's work discovered by its loopCandidates hook (docs/design-loop.md).",
  "",
  `usage: ${LOOP_USAGE.join("\n       ")}`,
  "",
  "add captures a loop definition (a JSON file) in the run hub: the definition, a copy of its profile and the bundle's manifest digest",
  "and version, kept under <hub dir>/loops/<name>/. The graph is found through <the file's directory>/plugins/<graph>, which must be a",
  "bundle whose manifest has a loop key and declares repository \"none\" (graphs that need a repository are not supported yet). A new loop",
  "is disabled, and nothing ticks it yet. Adding the same file again changes nothing; a different file for the same name is refused",
  "unless --replace, which also repairs a loop whose earlier add did not finish and keeps the loop's state.json. list shows the hub's",
  "loops; status shows one loop's definition digest, whether its bundle link still resolves to the captured manifest (unchanged,",
  "changed or missing), today's starts and its subjects' generations; rm forgets a loop and keeps its state.json, so a loop added",
  "again does not reuse a generation. These four talk to the hub's socket (default: the hub's own; --socket names another);",
  "--json prints the hub's JSON reply. Exit 0 ok, 1 an error (the message is on stderr).",
  "",
  "evaluate runs the hook (the manifest's loop key names the reads it may ask for, run with the runner config's read token) in a",
  "sandbox with no network, no home and no credentials, and prints the candidates it found. It refuses to run where the sandbox",
  "(bubblewrap) is not available. Exits 0 candidates (or a replay that reproduced), 1 the evaluator could not run (usage, a bundle",
  "that cannot be looped, no sandbox, a replay that differs), 2 the hook refused the profile, 3 blocked (hook error or limit),",
  "4 deferred (a read asked to wait). --json prints { outcome, transcript }, for --replay { replay: { ok, ... } }, and for a",
  "failure { error }. --replay <file> re-runs the hook on a recorded transcript with no reads.",
];

/** `graphloom loop <subcommand>`: `add`, `list`, `status` and `rm` talk to the hub; `evaluate` runs the hook here. */
export async function loopCommand(argv: string[], out: (line: string) => void = console.log, err: (line: string) => void = console.error): Promise<number> {
  const json = argv.includes("--json");
  const help = (rest: string[]) => rest.some((a) => a === "--help" || a === "-h");
  if (argv[0] === "add" || argv[0] === "list" || argv[0] === "status" || argv[0] === "rm") {
    if (help(argv.slice(1))) {
      for (const line of LOOP_HELP) out(line);
      return LOOP_EXIT.ok;
    }
    return loopHubCommand(argv, out, err);
  }
  if (argv.length === 0 || (argv[0] !== "evaluate" && help(argv)) || (argv[0] === "evaluate" && help(argv.slice(1)))) {
    if (argv.length === 0) {
      err(`usage: ${LOOP_USAGE.join("\n       ")}`);
      return LOOP_EXIT.failed;
    }
    for (const line of LOOP_HELP) out(line);
    return LOOP_EXIT.ok;
  }
  const failure = (message: string): number => {
    err(message);
    if (json) out(JSON.stringify({ error: message.split("\n")[0]!.replace(/^graphloom loop evaluate: /, "") }));
    return LOOP_EXIT.failed;
  };
  if (argv[0] !== "evaluate") return failure(`unknown loop subcommand ${JSON.stringify(argv[0])}\nusage: ${LOOP_USAGE.join("\n       ")}`);
  const parsed = parseLoopEvaluateArgs(argv.slice(1));
  if (parsed.error !== undefined) return failure(`graphloom loop evaluate: ${parsed.error}\nusage: ${LOOP_USAGE[0]}`);
  return loopEvaluate(parsed.options, out, err);
}

/** `loop add|list|status|rm`: one request to the hub, its reply printed. */
async function loopHubCommand(argv: string[], out: (line: string) => void, err: (line: string) => void): Promise<number> {
  const sub = argv[0]!;
  const json = argv.includes("--json");
  const fail = (message: string): number => {
    err(`graphloom loop ${sub}: ${message}`);
    if (json) out(JSON.stringify({ error: message.split("\n")[0] }));
    return LOOP_EXIT.failed;
  };
  let parsed;
  try {
    parsed = parseArgs({ args: argv.slice(1), allowPositionals: true, strict: true, options: { json: { type: "boolean" }, socket: { type: "string" }, replace: { type: "boolean" } } });
  } catch (e) {
    return fail(`${e instanceof Error ? e.message : String(e)}\nusage: ${LOOP_USAGE.find((line) => line.startsWith(`graphloom loop ${sub} `))}`);
  }
  const usage = `usage: ${LOOP_USAGE.find((line) => line.startsWith(`graphloom loop ${sub} `))}`;
  if (parsed.values.replace === true && sub !== "add") return fail(`--replace is only for add\n${usage}`);
  if (parsed.values.socket !== undefined && parsed.values.socket === "") return fail("--socket needs a nonempty value");
  const operands = parsed.positionals;
  if (sub === "list" ? operands.length !== 0 : operands.length !== 1) return fail(`${sub === "list" ? "takes no arguments" : `needs one ${sub === "add" ? "definition file" : "loop name"}`}\n${usage}`);
  const socket = parsed.values.socket !== undefined ? path.resolve(parsed.values.socket) : hubPaths().socket;
  const name = operands[0] ?? "";
  try {
    if (sub === "list") {
      const reply = await hubRequest<{ loops: LoopSummary[] }>("GET", "/v1/loops", undefined, socket);
      out(json ? JSON.stringify(reply) : formatLoopList(reply.loops));
    } else if (sub === "status") {
      const reply = await hubRequest<LoopStatusReply>("GET", `/v1/loops/${encodeURIComponent(name)}`, undefined, socket);
      out(json ? JSON.stringify(reply) : formatLoopStatus(reply));
    } else if (sub === "rm") {
      const reply = await hubRequest<LoopRemoveReply>("POST", `/v1/loops/${encodeURIComponent(name)}/remove`, {}, socket);
      out(json ? JSON.stringify(reply) : `removed loop ${reply.name}${reply.stateKept ? " (its state.json is kept, so its generations are not reused)" : ""}`);
    } else {
      const reply = await hubRequest<LoopAddReply>("POST", "/v1/loops", { definitionPath: path.resolve(name), ...(parsed.values.replace === true ? { replace: true } : {}) }, socket);
      out(json ? JSON.stringify(reply) : `${reply.unchanged ? "unchanged" : reply.replaced ? "replaced" : "added"} loop ${reply.loop.name} (${reply.loop.enabled ? "enabled" : "disabled"}, ${reply.loop.graph}/${reply.loop.profile} every ${reply.loop.every}, definition ${reply.loop.definitionDigest.slice(0, 12)})${reply.disabled === true ? `\nDISABLED: ${reply.reason}` : ""}`);
    }
    return LOOP_EXIT.ok;
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
}

function formatLoopList(loops: LoopSummary[]): string {
  if (loops.length === 0) return "no loops";
  return loops.map((l) => (l.complete
    ? `${l.name}  ${l.graph}/${l.profile}  every ${l.every}  ${l.enabled ? `enabled (${l.mode})` : "disabled"}  ${l.definitionDigest.slice(0, 12)}`
    : `${l.name}  incomplete: ${l.reason} (graphloom loop add <file> --replace repairs it, graphloom loop rm ${l.name} removes it)`)).join("\n");
}

function formatLoopStatus(l: LoopStatusReply): string {
  if (!l.complete) return `loop ${l.name}: incomplete: ${l.reason}\nrepair it with graphloom loop add <file> --replace, or remove it with graphloom loop rm ${l.name}`;
  const lines = [
    `loop ${l.name}: ${l.enabled ? "enabled" : "disabled"} (${l.mode})`,
    `graph ${l.graph}, profile ${l.profile} (digest ${l.profileDigest.slice(0, 12)}), every ${l.every}`,
    `definition ${l.definitionDigest.slice(0, 12)} from ${l.source}, captured ${l.capturedAt}`,
    `plugin link ${l.pluginLink}`,
    `bundle: ${l.bundle.state} (captured version ${l.bundle.captured.version}, manifest ${l.bundle.captured.manifestDigest.slice(0, 12)}${l.bundle.current ? `; now version ${l.bundle.current.version}, manifest ${l.bundle.current.manifestDigest.slice(0, 12)}` : ""}${l.bundle.reason ? `; ${l.bundle.reason}` : ""})`,
    `starts today: ${l.startsToday ?? "unknown"}`,
    `generations: ${Object.keys(l.generations).length === 0 ? "none" : Object.entries(l.generations).map(([k, v]) => `${k}=${v}`).join(", ")}`,
  ];
  if (l.stateError !== undefined) lines.push(`state.json: ${l.stateError}`);
  return lines.join("\n");
}

/** The manifest's `loop` key, checked: this bundle can be looped at protocol 1, with these reads. */
export function loopManifest(loaded: Loaded, graph: string): LoopManifest {
  if (loaded.loop === undefined) throw new Refused(`graph ${graph} does not discover work: its manifest has no loop key`);
  let manifest: LoopManifest;
  try {
    manifest = validateLoopManifest(loaded.loop);
  } catch (e) {
    if (e instanceof LoopReplyError) throw new Refused(`graph ${graph}: ${e.message}`);
    throw e;
  }
  if (manifest.protocol !== 1) throw new Refused(`graph ${graph} declares loop protocol ${manifest.protocol}; this GraphLoom supports 1`);
  return manifest;
}

/** The plugin child gets no credentials: a hook is pure data in, data out, and a read token is the evaluator's alone. */
function hookEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return env.PATH !== undefined ? { PATH: env.PATH } : {};
}

export async function loopEvaluate(options: LoopEvaluateOptions, out: (line: string) => void = console.log, err: (line: string) => void = console.error): Promise<number> {
  let plugin: PluginHost | undefined;
  let reads: LoopReadHost | undefined;
  let stopListening: (() => void) | undefined;
  try {
    // A usage error comes before anything is read: the runner config, the token, the bundle.
    if (options.now !== undefined && !validInstant(options.now)) throw new Refused(nowError(options.now));
    const env = options.env ?? process.env;
    const cwd = options.cwd ?? process.cwd();
    const outDir = path.resolve(cwd, options.out ?? ".");
    const graph = options.graph;
    const loaded = await loadBundle(outDir, graph);
    const manifest = loopManifest(loaded, graph);

    let profile: unknown;
    if (options.profile !== undefined) profile = await readProfile(await resolveProfile(options.profile, cwd, outDir, loaded.bundle));
    else if (loaded.requiresConfig) throw new Refused(`graph ${graph} needs a task config: name one with --profile <name|path>`);

    const transcript = options.replay !== undefined ? await readTranscript(path.resolve(cwd, options.replay)) : undefined;
    const hookTimeoutMs = options.hookTimeoutMs ?? DEFAULT_EVALUATE_LIMITS.hookTimeoutMs;

    // The hook never runs unconfined: where bubblewrap is not usable the evaluator refuses, and no flag changes that.
    const unsupported = await (options.confinementProbe ?? defaultConfinementProbe)();
    if (unsupported !== undefined) throw new Refused(`the graph's hook cannot be run, since it must run confined (no network, no home, no credentials): ${unsupported}`);
    const childEnv = hookEnv(env);
    stopListening = closeOnSignal(async () => {
      await reads?.close().catch(() => undefined);
      await plugin?.close().catch(() => undefined);
    }, options.signals);
    plugin = await createChildPluginHost({
      entryModule: loaded.entry,
      activeVersion: `${graph}@${loaded.version}`,
      generation: 1,
      cwd: loaded.bundle,
      // A little above the evaluator's own limit, so its message ("hook timed out ... at round R") is the one shown.
      callbackTimeoutMs: hookTimeoutMs + 2_000,
      env: childEnv,
      launcher: confinedHookLauncher({ bundle: loaded.bundle, env: childEnv }),
    }).catch((e: unknown) => {
      throw new Refused(`the graph's plugin did not start: ${e instanceof Error ? e.message : String(e)}`);
    });
    const host = plugin;
    const operationId = () => `op-${randomUUID().slice(0, 8)}`;
    const hook: EvaluateDeps["hook"] = async (input: LoopCandidatesInput) => {
      const result = await host.loopCandidates!({ runId: "loop-evaluate", operationId: operationId(), expectedStateRevision: 0 }, input);
      if (!result.ok) throw new Error(`the graph's loopCandidates failed (${result.observation.code}): ${result.observation.message}`);
      // Undefined means the plugin has no such hook; a hook that returned nothing is a malformed reply, and says so the same way.
      if (result.value === undefined) throw new Error(`graph ${graph} does not discover work: the plugin has no loopCandidates hook`);
      return result.value;
    };

    if (transcript !== undefined) {
      const verdict = await replay(transcript, hook, { profile, timeoutMs: hookTimeoutMs });
      if (verdict.ok) {
        out(options.json === true
          ? JSON.stringify({ replay: { ok: true, rounds: transcript.rounds.length } })
          : `replay ok: ${transcript.rounds.length} round${transcript.rounds.length === 1 ? "" : "s"} reproduced`);
        return LOOP_EXIT.ok;
      }
      err(`replay differs at round ${verdict.round}: ${verdict.reason}`);
      if (options.json === true) out(JSON.stringify({ replay: { ok: false, round: verdict.round, reason: verdict.reason } }));
      return LOOP_EXIT.failed;
    }

    const tickId = randomUUID().slice(0, 8);
    let read: EvaluateDeps["read"];
    if (manifest.reads.length > 0) {
      let config: RunnerConfig | undefined;
      try {
        config = await loadRunnerConfig(options.runnerConfig !== undefined ? { ...env, [RUNNER_CONFIG_ENV]: path.resolve(cwd, options.runnerConfig) } : env);
      } catch (e) {
        throw new Refused(e instanceof Error ? e.message : String(e));
      }
      if (config === undefined) throw new Refused(`graph ${graph} declares reads, which need a runner config with a github section: run graphloom setup, or pass --runner-config <path>`);
      try {
        reads = await createLoopReadHost({ config, env, loopName: graph, tickId });
      } catch (e) {
        throw new Refused(e instanceof Error ? e.message : String(e));
      }
      read = (r, signal) => reads!.read(r, signal);
    } else {
      // No declared read: the evaluator refuses any the hook asks for (allowedReads is empty), so none reaches a host.
      read = async () => ({ status: "failed", summary: "this bundle declares no loop reads" });
    }

    const outcome = await evaluate(
      { hook, read },
      { protocol: 1, profile, now: options.now ?? new Date().toISOString(), allowedReads: manifest.reads, limits: { hookTimeoutMs } },
    );
    report(outcome, options.json === true, out);
    return LOOP_EXIT[outcome.kind === "candidates" ? "ok" : outcome.kind];
  } catch (e) {
    if (e instanceof Refused || e instanceof IntakeError) {
      err(`graphloom loop evaluate: ${e.message}`);
      if (options.json === true) out(JSON.stringify({ error: e.message }));
      return LOOP_EXIT.failed;
    }
    throw e;
  } finally {
    stopListening?.();
    await reads?.close().catch(() => undefined);
    await plugin?.close().catch(() => undefined);
  }
}

async function readTranscript(file: string): Promise<Transcript> {
  let value: unknown;
  const text = await readBounded(file, MAX_TRANSCRIPT_BYTES, "transcript");
  try {
    value = JSON.parse(text) as unknown;
  } catch (e) {
    throw new Refused(`transcript ${file} cannot be read as JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  // `--json` prints `{ outcome, transcript }`; either that file or the bare transcript is accepted.
  const bare = typeof value === "object" && value !== null && "transcript" in value ? (value as { transcript: unknown }).transcript : value;
  const t = bare as Partial<Transcript> | null;
  if (typeof bare !== "object" || t === null || t.protocol !== 1 || typeof t.now !== "string" || !Array.isArray(t.rounds)) {
    throw new Refused(`transcript ${file} is not a loop transcript (protocol 1, now, rounds)`);
  }
  return t as Transcript;
}

/** A regular file's text, refused when it is larger than `max` bytes: the size is checked on the opened file, before it is read, and the read itself stops one byte past `max`. */
async function readBounded(file: string, max: number, what: string): Promise<string> {
  let handle;
  try {
    handle = await open(file, "r");
  } catch (e) {
    throw new Refused(`${what} ${file} cannot be read as JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Refused(`${what} ${file} is not a regular file`);
    if (stat.size > max) throw new Refused(`${what} ${file} is ${stat.size} bytes, more than ${max}`);
    const buffer = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, stat.size + 1, 0);
    if (bytesRead > max) throw new Refused(`${what} ${file} is more than ${max} bytes`);
    return buffer.toString("utf8", 0, bytesRead);
  } finally {
    await handle.close();
  }
}

function report(outcome: EvaluateOutcome, json: boolean, out: (line: string) => void): void {
  if (json) {
    const { transcript, ...rest } = outcome;
    out(JSON.stringify({ outcome: rest, transcript }, null, 2));
    return;
  }
  switch (outcome.kind) {
    case "candidates":
      out(`candidates: ${outcome.candidates.length}`);
      for (const c of outcome.candidates) out(`  ${c.key}  ${JSON.stringify(c.taskArgs)}`);
      break;
    case "refused":
      out(`refused: ${outcome.reason}`);
      break;
    case "blocked":
      out(`blocked: ${outcome.reason}`);
      break;
    case "deferred":
      out(`deferred until ${outcome.until}: ${outcome.reason}`);
      break;
  }
}
