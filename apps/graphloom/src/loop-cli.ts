// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { createHash, randomUUID } from "node:crypto";
import { open, realpath } from "node:fs/promises";
import { userInfo } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { IntakeError } from "@graphloom/controller";
import { evaluate, replay, validInstant, DEFAULT_EVALUATE_LIMITS, type EvaluateDeps, type EvaluateOutcome, type Transcript } from "@graphloom/loop";
import { createChildPluginHost, type PluginHost } from "@graphloom/plugin-host";
import { LoopReplyError, validateLoopManifest, type LoopCandidatesInput, type LoopManifest } from "@graphloom/sdk";
import { hubPaths } from "./hub-config.js";
import { HubHttpError, hubRequest } from "./hub-client.js";
import { type DisableAllReply, type LoopAddReply, type LoopDecisionsReply, type LoopHeld, type LoopReleaseReply, type LoopRemoveReply, type LoopStatusReply, type LoopSummary, type LoopUnparkReply, type TickReport, type TickStatusReply } from "./hub-loops.js";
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
  "graphloom loop enable <name> [--dry-run|--rehearsal] [--socket <path>] [--json]",
  "graphloom loop disable <name> [--socket <path>] [--json]",
  "graphloom loop disable --all [--socket <path>] [--json]",
  "graphloom loop tick <name> [--dry-run] [--socket <path>] [--json]",
  "graphloom loop decisions <name> [--limit <n>] [--socket <path>] [--json]",
  "graphloom loop unpark <name> <subject> [--socket <path>] [--json]",
  "graphloom loop release <name> [--socket <path>] [--json]",
];

const HUB_SUBCOMMANDS = ["add", "list", "status", "rm", "enable", "disable", "tick", "decisions", "unpark", "release"];
/** How `loop tick` waits for the hub's answer: it polls the tick's route and gives up after a minute. */
export interface LoopCliTiming { pollMs: number; timeoutMs: number }
const DEFAULT_TIMING: LoopCliTiming = { pollMs: 500, timeoutMs: 60_000 };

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
  /** The loop's name, for the read host's scratch directory and logs; the graph id when absent. */
  loopName?: string;
  /**
   * The bundle the caller pinned: the directory `<out>/plugins/<graph>` must resolve to and the sha256 of its manifest. The
   * evaluator refuses to start when either differs, so what it runs is what the caller checked (the hub's tick).
   */
  bundle?: { path: string; manifestDigest: string };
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
  "bundle whose manifest has a loop key. A graph that needs a repository (manifest repository \"required\") gets its task repository resolved",
  "at add and again at every tick: the loop file's repo (absolute, or relative to the file), else the runner config's repositories map (slug to",
  "absolute path) keyed by the profile's top-level project string, else the file's directory when it is a git repository; add refuses naming",
  "what it tried (the file's directory counts only when it is the repository's top level), and a tick is blocked when the resolution changed",
  "since add. Editing the runner config (a repositories entry included) changes the digest every hub submission pins, so unfinished runs",
  "become unresumable (pinned runtime configuration changed): edit it when no run is unfinished, and keep looped projects' entries stable. A new loop",
  "is disabled, so nothing ticks it until it is enabled. Adding the same file again changes nothing; a different file for the same name is refused",
  "unless --replace, which also repairs a loop whose earlier add did not finish and keeps the loop's state.json. list shows the hub's",
  "loops; status shows one loop's definition digest, whether its bundle link still resolves to the captured manifest (unchanged,",
  "changed or missing), today's starts, live runs, its subjects' generations and their latest decision; rm forgets a loop and keeps its state.json, so a loop added",
  "again does not reuse a generation. These talk to the hub's socket (default: the hub's own; --socket names another);",
  "--json prints the hub's JSON reply. Exit 0 ok, 1 an error (the message is on stderr).",
  "",
  "enable and disable set the loop's flag, and an enabled loop ticks on its schedule: the hub looks at its enabled loops every 30 seconds",
  "and ticks one that is due, at most one tick per loop at a time and at most the hub's loopEvaluators evaluators at once (first come,",
  "first served). A loop's next tick is the start of its last tick plus its interval plus a spread of up to 10% of the interval (at most",
  "five minutes); a loop that never ticked is due at once; after the hub was down an overdue loop ticks once, then goes back on its",
  "interval; a tick the hub's own stop cut off is \"interrupted\", not blocked, and runs again about a minute after it started, once the",
  "hub is back; a deferred outcome holds scheduled ticks back until its time. enable makes the loop live (its ticks submit runs), enable",
  "--dry-run makes it dry-run (its ticks only record decisions), enable --rehearsal makes it a rehearsal: everything as live, but the",
  "loop keeps a separate store (<hub dir>/loops/<name>/rehearsal/state.json) and its submissions are rehearsals on the stand-ins, with",
  "keys scoped apart from real ones. A loop whose definition has no task template cannot be enabled live or as a rehearsal. enable and",
  "disable <name> are refused while a tick of the loop is in flight. A new loop is disabled. disable --all is the kill switch: it disables",
  "every loop at once; a loop with a tick in flight is not interrupted, it is listed as pending and is disabled when that tick finishes",
  "(a hub restarted before then forgets the mark: run it again). The hub's health shows the loops' counts and the next tick.",
  "",
  "A definition's task may carry \"toolchains\": { \"go\": \"1.27.4\", \"node\": \"24.22.3\" } (exact versions): every task the loop composes",
  "declares them, add, enable and every tick resolve them against the operator's toolchains config (docs/design-toolchains.md) and refuse or",
  "block with the mapped versions when one does not resolve, and each run pins them at its intake. A replace that changes them disables the loop again.",
  "A value may be \"from:go.mod\" (or another repository file that holds the version, docs/design-toolchains.md section 2.1): each run reads it",
  "at its own base at intake, so a repository's version bump needs no add --replace; the hub process checks only its shape.",
  "A definition's task may carry \"baseSource\": \"local\": each start then pins the clone's checked-out HEAD instead of fetching the",
  "repository's remote and pinning its default branch's current head (the default for a live start; docs/design-run-hub.md section 3.5).",
  "add --replace keeps an enabled loop enabled, in its mode, when only every and limits changed; any other change (task, profile, bundle,",
  "repository, ...) disables it. add always prints what a replace changed and whether the loop is enabled now, and why.",
  "The toolchains the bundle declares for the loop's profile (GraphDefinition.toolchains) come with each run through its profile, the",
  "definition's winning per name: a live tick's submit preflight checks them, and each run pins them at its intake.",
  "",
  "tick --dry-run asks the hub to evaluate a loop once and print what it would do (each candidate, started or skipped and why, or",
  "the refused, blocked or deferred outcome) without writing a state intent or submitting anything; the hub keeps the decision log",
  "(decisions.ndjson) and the tick's file under <hub dir>/loops/<name>/. tick without --dry-run is a live tick: it needs the loop",
  "enabled live, settles the loop's unfinished intents first, runs the evaluator in the hub's own contained child, preflights the task of",
  "the first start once, and then for each start writes its intent, composes the task from the definition's task template, captures",
  "it and submits it to the hub under the key loop:<name>:<subject>:<generation>, and prints the submissions it created. Nothing is",
  "submitted after a failed preflight or a blocked tick. decisions prints the newest log entries (--limit 1 to 50, default",
  "10). unpark bumps a subject's generation so its next run key is new: it is refused while the subject's current run is live",
  "(queued, running or waiting) and for a subject the loop never recorded; the next tick may then start it again.",
  "",
  "Stop the line: when a run the loop started becomes blocked or ends failed or canceled (a memory kill included; succeeded and",
  "succeeded (skipped) are success), the loop is held: its ticks still run and record each candidate as \"held by <subject>",
  "(<outcome>)\", but it starts nothing until release <name>, which records who released it and when and acknowledges every",
  "run that had ended badly by then. The hold is kept in the loop's state.json, so it survives a hub restart; enable, disable",
  "and unpark do not lift it. status, list and decisions show it, and so does hub status. A loop's submissions carry their",
  "subject (the candidate's key): the hub runs one submission per subject, so a candidate whose subject another submission",
  "holds (a hand hub submit --subject, another loop) is skipped as \"held by <submission> (<state>)\", which does not hold the loop.",
  "",
  "evaluate runs the hook (the manifest's loop key names the reads it may ask for, run with the runner config's read token) in a",
  "sandbox with no network, no home and no credentials, and prints the candidates it found. It refuses to run where the sandbox",
  "(bubblewrap) is not available. Exits 0 candidates (or a replay that reproduced), 1 the evaluator could not run (usage, a bundle",
  "that cannot be looped, no sandbox, a replay that differs), 2 the hook refused the profile, 3 blocked (hook error or limit),",
  "4 deferred (a read asked to wait). --json prints { outcome, transcript }, for --replay { replay: { ok, ... } }, and for a",
  "failure { error }. --replay <file> re-runs the hook on a recorded transcript with no reads.",
];

/** `graphloom loop <subcommand>`: `add`, `list`, `status` and `rm` talk to the hub; `evaluate` runs the hook here. */
/** `loop add`'s reply: what happened, what a replace changed, and always whether the loop is enabled now and why. */
export function formatAddReply(reply: LoopAddReply): string {
  const l = reply.loop;
  const lines = [`${reply.unchanged ? "unchanged" : reply.replaced ? "replaced" : "added"} loop ${l.name} (${l.enabled ? `enabled, ${l.mode}` : "disabled"}, ${l.graph}/${l.profile} every ${l.every}, definition ${l.definitionDigest.slice(0, 12)})`];
  if (reply.changes !== undefined && reply.changes.length > 0) lines.push(`changed: ${reply.changes.join(", ")}`);
  if (reply.disabled === true) lines.push(`DISABLED: ${reply.reason}`);
  else if (reply.unchanged) lines.push(`the definition is the same, so nothing changed: the loop stays ${l.enabled ? `enabled (${l.mode})` : "disabled"}`);
  else if (!reply.replaced) lines.push(`a new loop starts disabled; check it with graphloom loop tick ${l.name} --dry-run, then graphloom loop enable ${l.name}`);
  else if (l.enabled) lines.push(`the loop stays enabled (${l.mode}): ${reply.changes !== undefined && reply.changes.length > 0 ? "the replace changed only its schedule or limits" : "the replace changed nothing that needs a new check"}`);
  else lines.push(`the loop stays disabled, as it was; enable it with graphloom loop enable ${l.name}`);
  return lines.join("\n");
}

export async function loopCommand(argv: string[], out: (line: string) => void = console.log, err: (line: string) => void = console.error, timing: LoopCliTiming = DEFAULT_TIMING): Promise<number> {
  const json = argv.includes("--json");
  const help = (rest: string[]) => rest.some((a) => a === "--help" || a === "-h");
  if (HUB_SUBCOMMANDS.includes(argv[0] ?? "")) {
    if (help(argv.slice(1))) {
      for (const line of LOOP_HELP) out(line);
      return LOOP_EXIT.ok;
    }
    return loopHubCommand(argv, out, err, timing);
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
async function loopHubCommand(argv: string[], out: (line: string) => void, err: (line: string) => void, timing: LoopCliTiming): Promise<number> {
  const sub = argv[0]!;
  const json = argv.includes("--json");
  const fail = (message: string): number => {
    err(`graphloom loop ${sub}: ${message}`);
    if (json) out(JSON.stringify({ error: message.split("\n")[0] }));
    return LOOP_EXIT.failed;
  };
  let parsed;
  try {
    parsed = parseArgs({ args: argv.slice(1), allowPositionals: true, strict: true, options: { json: { type: "boolean" }, socket: { type: "string" }, replace: { type: "boolean" }, "dry-run": { type: "boolean" }, rehearsal: { type: "boolean" }, all: { type: "boolean" }, limit: { type: "string" } } });
  } catch (e) {
    return fail(`${e instanceof Error ? e.message : String(e)}\nusage: ${LOOP_USAGE.filter((line) => line.startsWith(`graphloom loop ${sub} `)).join("\n       ")}`);
  }
  const usage = `usage: ${LOOP_USAGE.filter((line) => line.startsWith(`graphloom loop ${sub} `)).join("\n       ")}`;
  if (parsed.values.replace === true && sub !== "add") return fail(`--replace is only for add\n${usage}`);
  if (parsed.values["dry-run"] === true && sub !== "tick" && sub !== "enable") return fail(`--dry-run is only for tick and enable\n${usage}`);
  if (parsed.values.rehearsal === true && sub !== "enable") return fail(`--rehearsal is only for enable\n${usage}`);
  if (parsed.values.rehearsal === true && parsed.values["dry-run"] === true) return fail(`--dry-run and --rehearsal exclude each other\n${usage}`);
  if (parsed.values.all === true && sub !== "disable") return fail(`--all is only for disable\n${usage}`);
  if (parsed.values.limit !== undefined && sub !== "decisions") return fail(`--limit is only for decisions\n${usage}`);
  if (parsed.values.socket !== undefined && parsed.values.socket === "") return fail("--socket needs a nonempty value");
  const operands = parsed.positionals;
  const wanted = sub === "list" || (sub === "disable" && parsed.values.all === true) ? 0 : sub === "unpark" ? 2 : 1;
  if (operands.length !== wanted) return fail(`${wanted === 0 ? "takes no arguments" : sub === "unpark" ? "needs a loop name and a subject" : `needs one ${sub === "add" ? "definition file" : "loop name"}`}\n${usage}`);
  let limit: number | undefined;
  if (parsed.values.limit !== undefined) {
    if (!/^\d{1,3}$/.test(parsed.values.limit) || Number(parsed.values.limit) < 1 || Number(parsed.values.limit) > 50) return fail(`--limit must be a whole number from 1 to 50\n${usage}`);
    limit = Number(parsed.values.limit);
  }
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
    } else if (sub === "tick") {
      const started = await hubRequest<{ tickId: string }>("POST", `/v1/loops/${encodeURIComponent(name)}/tick`, { dryRun: parsed.values["dry-run"] === true }, socket);
      const deadline = Date.now() + timing.timeoutMs;
      let reply: TickStatusReply = { status: "running", tickId: started.tickId, startedAt: "" };
      while (reply.status === "running") {
        if (Date.now() >= deadline) return fail(`tick ${started.tickId} has not finished after ${Math.round(timing.timeoutMs / 1000)} s; it keeps running in the hub (graphloom loop decisions ${name} shows it when it is done)`);
        await new Promise((resolve) => setTimeout(resolve, timing.pollMs));
        try { reply = await hubRequest<TickStatusReply>("GET", `/v1/loops/${encodeURIComponent(name)}/ticks/${encodeURIComponent(started.tickId)}`, undefined, socket); }
        catch (error) {
          if (error instanceof HubHttpError && error.status !== 503) throw error;
          return fail(`the hub stopped, or cannot be reached, before tick ${started.tickId} answered (${error instanceof Error ? error.message : String(error)}); once it runs again, graphloom loop decisions ${name} shows how the tick ended (interrupted: the hub's stop cut it off)`);
        }
      }
      if (reply.status === "failed") return fail(`tick ${reply.tickId} failed: ${reply.error}`);
      out(json ? JSON.stringify(reply) : formatTick(name, reply));
    } else if (sub === "disable" && parsed.values.all === true) {
      const reply = await hubRequest<DisableAllReply>("POST", "/v1/loops-all/disable", {}, socket);
      out(json ? JSON.stringify(reply) : formatDisableAll(reply));
    } else if (sub === "enable" || sub === "disable") {
      const body = sub === "enable" ? { ...(parsed.values["dry-run"] === true ? { dryRun: true } : {}), ...(parsed.values.rehearsal === true ? { rehearsal: true } : {}) } : {};
      const reply = await hubRequest<LoopStatusReply>("POST", `/v1/loops/${encodeURIComponent(name)}/${sub}`, body, socket);
      out(json ? JSON.stringify(reply) : reply.complete ? `loop ${reply.name} is ${reply.enabled ? `enabled (${reply.mode})` : "disabled"}` : `loop ${reply.name}: incomplete: ${reply.reason}`);
    } else if (sub === "decisions") {
      const reply = await hubRequest<LoopDecisionsReply>("GET", `/v1/loops/${encodeURIComponent(name)}/decisions${limit !== undefined ? `?limit=${limit}` : ""}`, undefined, socket);
      out(json ? JSON.stringify(reply) : reply.entries.length === 0 ? "no decisions logged" : reply.entries.map((e) => formatLogEntry(e as Partial<TickReport> & { at?: string })).join("\n"));
    } else if (sub === "release") {
      const reply = await hubRequest<LoopReleaseReply>("POST", `/v1/loops/${encodeURIComponent(name)}/release`, { by: operatorName() }, socket);
      out(json ? JSON.stringify(reply) : [`released loop ${reply.name}: it was held by ${reply.released.subject} (${reply.released.outcome}, ${reply.released.key}); released by ${reply.by} at ${reply.at}`,
        ...reply.acknowledged.map((a) => `acknowledged with it: ${a.key} (${a.outcome})`)].join("\n"));
    } else if (sub === "unpark") {
      const reply = await hubRequest<LoopUnparkReply>("POST", `/v1/loops/${encodeURIComponent(name)}/unpark`, { subject: operands[1] }, socket);
      out(json ? JSON.stringify(reply) : `unparked ${reply.subject} in loop ${reply.name}: generation ${reply.generation}, the next run key is ${reply.key} (was ${reply.previousKey})${(reply.warnings ?? []).map((w) => `\nwarning: ${w}`).join("")}`);
    } else {
      const reply = await hubRequest<LoopAddReply>("POST", "/v1/loops", { definitionPath: path.resolve(name), ...(parsed.values.replace === true ? { replace: true } : {}) }, socket);
      out(json ? JSON.stringify(reply) : formatAddReply(reply));
    }
    return LOOP_EXIT.ok;
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
}

function formatDisableAll(r: DisableAllReply): string {
  const lines = [`disabled ${r.disabled.length} loop${r.disabled.length === 1 ? "" : "s"}${r.disabled.length > 0 ? `: ${r.disabled.join(", ")}` : ""}`];
  if (r.pending.length > 0) lines.push(`tick in flight, disabled when it finishes (not interrupted): ${r.pending.join(", ")}`);
  if (r.alreadyDisabled.length > 0) lines.push(`already disabled: ${r.alreadyDisabled.join(", ")}`);
  if (r.incomplete.length > 0) lines.push(`incomplete, not enabled: ${r.incomplete.join(", ")}`);
  return lines.join("\n");
}

/** Who runs `loop release`: the user's login name, recorded with the release. */
function operatorName(): string {
  try { return userInfo().username || "operator"; } catch { return "operator"; }
}

/** A hold as one phrase. */
function heldText(h: LoopHeld): string {
  return `HELD by ${h.subject} (${h.outcome})${h.recorded ? "" : " [recorded at the next tick]"}`;
}

function formatLoopList(loops: LoopSummary[]): string {
  if (loops.length === 0) return "no loops";
  return loops.map((l) => (l.complete
    ? `${l.name}  ${l.graph}/${l.profile}  every ${l.every}  ${l.enabled ? `enabled (${l.mode})` : "disabled"}  ${l.definitionDigest.slice(0, 12)}${l.held !== undefined ? `  ${heldText(l.held)}` : ""}${l.held === undefined && (l.blockedSubjects?.length ?? 0) > 0 ? `  ${l.blockedSubjects!.length} subject(s) BLOCKED` : ""}${l.blocked !== undefined ? `  BLOCKED: ${l.blocked.reason}` : ""}`
    : `${l.name}  incomplete: ${l.reason} (graphloom loop add <file> --replace repairs it, graphloom loop rm ${l.name} removes it)`)).join("\n");
}

/** The one-line summary of a tick's outcome. */
function formatOutcome(result: TickReport["result"], decisions: TickReport["decisions"]): string {
  if (result.kind === "decided") return `decided: ${decisions.filter((d) => d.action === "start").length} to start, ${decisions.filter((d) => d.action === "skip").length} skipped`;
  if (result.kind === "deferred") return `deferred until ${result.until}: ${result.reason}`;
  if ((result.kind as string) === "recovered") return "recovery of unfinished intents";
  return `${result.kind}: ${result.reason}`;
}

function formatTick(name: string, t: TickReport): string {
  const lines = [`${t.dryRun ? "dry-run tick" : t.rehearsal === true ? "rehearsal tick" : "tick"} ${t.tickId} of loop ${name} at ${t.now}: ${formatOutcome(t.result, t.decisions)}`];
  if (t.held !== undefined) lines.push(`the loop is held by ${t.held.subject} (${t.held.outcome}): it starts nothing until graphloom loop release ${name}`);
  if (t.held === undefined) for (const b of t.blockedSubjects ?? []) lines.push(`subject blocked: ${b.subject} (submission ${b.submissionId ?? "?"}) waits for the operator and is skipped; the loop goes on with the others`);
  if (t.autoReleased !== undefined) lines.push(`released: held submission ${t.autoReleased.submissionId ?? "?"} ${t.autoReleased.why}; the hold of ${t.autoReleased.subject} (${t.autoReleased.outcome}) is lifted by the tick`);
  if (t.releaseAccepted !== undefined) lines.push(`bundle: accepted ${t.releaseAccepted.from} → ${t.releaseAccepted.to} from release ${t.releaseAccepted.release}; the loop keeps its state`);
  if (t.versionOnly !== undefined) lines.push(`bundle: version-only change ${t.versionOnly.from} → ${t.versionOnly.to} (code unchanged); accepted automatically`);
  if (t.bundleDigest !== undefined) lines.push(`bundle version ${t.version}, manifest ${t.bundleDigest.slice(0, 12)}`);
  if (t.detail !== undefined) lines.push(`bundle: ${t.detail}`);
  for (const d of t.decisions) lines.push(`  ${d.action === "start" ? (t.dryRun ? "would start" : "started    ") : "skip       "} ${d.subject} (${d.key})${d.reason !== undefined ? `: ${d.reason}` : ""}`);
  for (const n of t.notices ?? []) lines.push(`  ${t.dryRun || t.rehearsal === true ? "would show in the inbox, once:" : "notice     "} ${n.id}: ${n.text}`);
  if (t.droppedDecisions > 0) lines.push(`  and ${t.droppedDecisions} more decisions not shown`);
  if (t.dryRun) lines.push("nothing was written to the loop's state or submitted");
  else if ((t.submissions ?? []).length === 0) lines.push("no submission was created");
  else for (const s of t.submissions!) lines.push(`submitted ${s.key}: submission ${s.submissionId}, run ${s.runId}`);
  return lines.join("\n");
}

function formatLogEntry(e: Partial<TickReport> & { at?: string; candidates?: number }): string {
  const decisions = e.decisions ?? [];
  const head = `${e.at ?? "?"} ${e.tickId ?? "?"}${e.dryRun === true ? " (dry run)" : e.rehearsal === true ? " (rehearsal)" : ""}: ${e.result !== undefined ? formatOutcome(e.result, decisions) : "unreadable entry"}${e.held !== undefined ? `; held by ${e.held.subject} (${e.held.outcome})` : ""}${e.autoReleased !== undefined ? `; released: held submission ${e.autoReleased.submissionId ?? "?"} ${e.autoReleased.why}` : ""}`;
  return [head, ...decisions.map((d) => `    ${d.action} ${d.subject}${d.reason !== undefined ? `: ${d.reason}` : ""}`), ...(e.notices ?? []).map((n) => `    notice ${n.id}: ${n.text}`)].join("\n");
}

function formatLoopStatus(l: LoopStatusReply): string {
  if (!l.complete) return `loop ${l.name}: incomplete: ${l.reason}\nrepair it with graphloom loop add <file> --replace, or remove it with graphloom loop rm ${l.name}`;
  const lines = [
    `loop ${l.name}: ${l.enabled ? "enabled" : "disabled"} (${l.mode})`,
    ...(l.blocked !== undefined ? [`BLOCKED since ${l.blocked.at}: ${l.blocked.reason}; it starts nothing until this is dealt with (graphloom loop decisions ${l.name}, graphloom hub inbox)`] : []),
    ...(l.held !== undefined ? [`${heldText(l.held)}: ${l.held.key}${l.held.submissionId !== undefined ? `, submission ${l.held.submissionId}` : ""}, run ${l.held.runId}${l.held.at !== undefined ? `, since ${l.held.at}` : ""}; it starts nothing until graphloom loop release ${l.name}`] : []),
    ...(l.held === undefined ? (l.blockedSubjects ?? []).map((b) => `SUBJECT BLOCKED: ${b.subject}: run ${b.runId}${b.submissionId !== undefined ? `, submission ${b.submissionId}` : ""} waits for the operator; the subject is skipped until it is resumed, canceled or archived (graphloom hub inspect ${b.submissionId ?? b.runId}); canceling it resolves the subject and does not hold the loop, while a run that then fails does; the loop goes on with the others`) : []),
    ...(l.dailyCap !== undefined ? [`DAILY CAP: ${l.dailyCap.skipped} subject(s) skipped by maxStartsPerDay (${l.dailyCap.startsToday} of ${l.dailyCap.cap} starts today, tick ${l.dailyCap.tickId}); they wait until 00:00 UTC, or raise the cap or remove it from the loop file (graphloom loop add <file> --replace)`] : []),
    ...(l.lastRelease !== undefined ? [`last released by ${l.lastRelease.by} at ${l.lastRelease.at} (it was held by ${l.lastRelease.hold.subject} (${l.lastRelease.hold.outcome}))`] : []),
    `graph ${l.graph}, profile ${l.profile} (digest ${l.profileDigest.slice(0, 12)}), every ${l.every}`,
    `definition ${l.definitionDigest.slice(0, 12)} from ${l.source}, captured ${l.capturedAt}`,
    `plugin link ${l.pluginLink}`,
    ...(l.repository !== undefined ? [`repository ${l.repository.path} (${l.repository.source === "definition" ? "the loop file's repo" : l.repository.source === "runner-config" ? `runner config repositories[${l.repository.project ?? ""}]` : "the loop file's directory"})`] : []),
    ...(l.bundle.state === "version-only" && l.bundle.current !== undefined
      ? [`bundle: version-only change ${l.bundle.captured.version} → ${l.bundle.current.version} (code unchanged); the next tick accepts it`]
      : []),
    ...(l.bundle.captured.previous?.release !== undefined && l.bundle.state !== "release"
      ? [`bundle: accepted ${l.bundle.captured.previous.version} → ${l.bundle.captured.version} from release ${l.bundle.captured.previous.release} at ${l.bundle.captured.previous.acceptedAt}`]
      : []),
    ...(l.bundle.captured.previous !== undefined && l.bundle.captured.previous.release === undefined && l.bundle.state !== "version-only"
      ? [`bundle: version-only change ${l.bundle.captured.previous.version} → ${l.bundle.captured.version} (code unchanged); accepted automatically at ${l.bundle.captured.previous.acceptedAt}`]
      : []),
    `bundle: ${l.bundle.state} (captured version ${l.bundle.captured.version}, manifest ${l.bundle.captured.manifestDigest.slice(0, 12)}${l.bundle.current ? `; now version ${l.bundle.current.version}, manifest ${l.bundle.current.manifestDigest.slice(0, 12)}` : ""}${l.bundle.reason ? `; ${l.bundle.reason}` : ""})`,
    ...(l.definition.task?.toolchains !== undefined ? [`toolchains: ${Object.entries(l.definition.task.toolchains).sort(([a], [b]) => (a < b ? -1 : 1)).map(([n, v]) => `${n} ${v}`).join(", ")}`] : []),
    `starts today: ${l.startsToday ?? "unknown"}, live runs: ${l.liveRuns ?? "unknown"}`,
    ...(l.pluginDefects !== undefined ? [`plugin defect: ${l.pluginDefects.join(", ")} stopped final on a defect of the plugin (graphloom hub inspect <submission>); a resume stops the same way until a fixed plugin version is installed`] : []),
    `schedule: ${l.enabled ? `next tick ${l.schedule.nextTickAt ?? "unknown"}` : "not scheduled (disabled)"}${l.schedule.lastTickStartedAt !== undefined ? `, last tick started ${l.schedule.lastTickStartedAt}` : ", never ticked"}${l.schedule.deferredUntil !== undefined ? `, deferred until ${l.schedule.deferredUntil}` : ""}${l.schedule.disablePending ? ", disable pending (a tick is in flight)" : ""}`,
    ...(l.schedule.lastTick !== undefined ? [`last tick ${l.schedule.lastTick.tickId}: ${l.schedule.lastTick.result}${l.schedule.lastTick.reason !== undefined ? ` (${l.schedule.lastTick.reason})` : ""}${l.schedule.lastTick.dryRun ? " [dry run]" : ""}`] : []),
    `generations: ${Object.keys(l.generations).length === 0 ? "none" : Object.entries(l.generations).map(([k, v]) => `${k}=${v}`).join(", ")}`,
  ];
  if (l.stateError !== undefined) lines.push(`state.json: ${l.stateError}`);
  const latest = Object.entries(l.latest);
  if (latest.length > 0) {
    lines.push("latest decision per subject:");
    for (const [subject, d] of latest) lines.push(`  ${subject}: ${d.action}${d.reason !== undefined ? ` (${d.reason})` : ""} at ${d.at}, tick ${d.tickId}`);
  }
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
    if (options.bundle !== undefined) {
      const found = await realpath(loaded.bundle).catch(() => undefined);
      const pinned = await realpath(options.bundle.path).catch(() => undefined);
      if (found === undefined || pinned === undefined || found !== pinned) throw new Refused(`the bundle ${loaded.bundle} is not the pinned bundle ${options.bundle.path}; refusing to evaluate it`);
      const digest = createHash("sha256").update(loaded.manifestRaw).digest("hex");
      if (digest !== options.bundle.manifestDigest) throw new Refused(`the bundle's manifest digest ${digest.slice(0, 12)} differs from the pinned ${options.bundle.manifestDigest.slice(0, 12)}; refusing to evaluate it`);
    }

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
        reads = await createLoopReadHost({ config, env, loopName: options.loopName ?? graph, tickId });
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
      if (outcome.skipped !== undefined && outcome.skipped.length > 0) {
        out(`skipped by the plugin: ${outcome.skipped.length}`);
        for (const s of outcome.skipped) out(`  ${s.key}: ${s.reason}`);
      }
      for (const n of outcome.notices ?? []) out(`notice ${n.id}: ${n.text}`);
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
