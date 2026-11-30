// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { parseArgs } from "node:util";
import { validInstant } from "@graphloom/loop";
import { loopEvaluate, LOOP_EXIT } from "./loop-cli.js";

/**
 * `graphloom __loop-evaluate`: the internal command the hub runs, contained in its own cgroup, to evaluate one loop for one
 * tick (docs/design-loop.md section 14.9). Not a user command: it is in no help and no skill.
 *
 * Protocol. The hub starts it, moves it into the cgroup, and only then writes one start line to its stdin; the child does no
 * work (reads no bundle, loads no config, starts no hook) until it has that line, and ends with an error when stdin ends
 * without one. It then runs `loop evaluate` on the pinned bundle and prints exactly one line of JSON on stdout:
 * `{ outcome, transcript }` (an `{ error }` object when the evaluator could not run). Exit codes are `loop evaluate`'s (0
 * candidates, 1 could not run, 2 refused, 3 blocked, 4 deferred).
 */
const PARENT_POLL_MS = 1000;

/** Exits (with the failed code) once the parent process id changes, which is what a dead parent looks like. Returns the timer so a test can stop it. */
export function watchParent(ppid: () => number, exit: (code: number) => void, intervalMs = PARENT_POLL_MS): ReturnType<typeof setInterval> {
  const parent = ppid();
  const timer = setInterval(() => { if (ppid() !== parent) { clearInterval(timer); exit(LOOP_EXIT.failed); } }, intervalMs);
  timer.unref();
  return timer;
}
export const LOOP_EVALUATE_START_LINE = "graphloom-loop-evaluate-start-v1";
const START_WAIT_MS = 30_000;
const MAX_START_BYTES = 1024;

/** The first line of `stream` (without its newline): rejects when the stream ends, is too long or is silent for `timeoutMs`. */
export function readStartLine(stream: NodeJS.ReadableStream, timeoutMs = START_WAIT_MS): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = "";
    const done = (finish: () => void) => {
      clearTimeout(timer);
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("error", onError);
      finish();
    };
    const onData = (chunk: Buffer | string) => {
      text += chunk.toString();
      const newline = text.indexOf("\n");
      if (newline >= 0) done(() => resolve(text.slice(0, newline)));
      else if (text.length > MAX_START_BYTES) done(() => reject(new Error("the start line is too long")));
    };
    const onEnd = () => done(() => reject(new Error("stdin ended before the start line")));
    const onError = (error: Error) => done(() => reject(error));
    const timer = setTimeout(() => done(() => reject(new Error(`no start line within ${timeoutMs} ms`))), timeoutMs);
    timer.unref();
    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onError);
  });
}

export interface LoopEvaluateChildDeps {
  stdin?: NodeJS.ReadableStream;
  out?: (line: string) => void;
  err?: (line: string) => void;
  env?: NodeJS.ProcessEnv;
  /** Tests pass `loopEvaluate`'s own options through to the evaluator (a confinement probe, a shorter hook timeout). */
  evaluator?: Partial<Parameters<typeof loopEvaluate>[0]>;
  startWaitMs?: number;
}

export const LOOP_EVALUATE_CHILD_USAGE = "__loop-evaluate <graph> --out <dir> --profile <file> --now <iso> --bundle <dir> --bundle-digest <sha256> --loop-name <name> --json";

export async function loopEvaluateChild(argv: string[], deps: LoopEvaluateChildDeps = {}): Promise<number> {
  const out = deps.out ?? ((line: string) => { process.stdout.write(`${line}\n`); });
  const err = deps.err ?? ((line: string) => { process.stderr.write(`${line}\n`); });
  const fail = (message: string): number => {
    err(`graphloom __loop-evaluate: ${message}`);
    out(JSON.stringify({ error: message }));
    return LOOP_EXIT.failed;
  };
  let parsed;
  try {
    parsed = parseArgs({
      args: argv, allowPositionals: true, strict: true,
      options: { out: { type: "string" }, profile: { type: "string" }, now: { type: "string" }, bundle: { type: "string" }, "bundle-digest": { type: "string" }, "loop-name": { type: "string" }, json: { type: "boolean" } },
    });
  } catch (error) { return fail(`${error instanceof Error ? error.message : String(error)}\nusage: ${LOOP_EVALUATE_CHILD_USAGE}`); }
  const v = parsed.values;
  const [graph] = parsed.positionals;
  if (graph === undefined || parsed.positionals.length !== 1 || v.out === undefined || v.profile === undefined || v.now === undefined || v.bundle === undefined || v["bundle-digest"] === undefined || v["loop-name"] === undefined || v.json !== true) {
    return fail(`needs a graph and --out --profile --now --bundle --bundle-digest --loop-name --json\nusage: ${LOOP_EVALUATE_CHILD_USAGE}`);
  }
  if (!validInstant(v.now)) return fail(`--now must be a UTC instant ending in Z, got ${JSON.stringify(v.now)}`);
  if (!/^[0-9a-f]{64}$/.test(v["bundle-digest"])) return fail("--bundle-digest must be a sha256 digest");
  if (![v.out, v.profile, v.bundle].every((p) => p.startsWith("/"))) return fail("--out, --profile and --bundle must be absolute paths");

  // Nothing is read, loaded or started before the hub says the child is inside its cgroup.
  try {
    const line = await readStartLine(deps.stdin ?? process.stdin, deps.startWaitMs);
    if (line !== LOOP_EVALUATE_START_LINE) return fail("the start line is not the expected one");
  } catch (error) { return fail(error instanceof Error ? error.message : String(error)); }
  if (deps.stdin === undefined) {
    process.stdin.destroy();
    // The hub is this process's parent. If it dies (SIGKILL, a crash) the child is re-parented and would otherwise run on until its
    // current read returns, beside the evaluator of the restarted hub; it exits instead. Only a real child watches: tests inject stdin.
    watchParent(() => process.ppid, (code) => process.exit(code));
  }

  const lines: string[] = [];
  let code: number;
  try {
    code = await loopEvaluate(
      { graph, out: v.out, profile: v.profile, now: v.now, json: true, loopName: v["loop-name"], bundle: { path: v.bundle, manifestDigest: v["bundle-digest"] }, ...(deps.env !== undefined ? { env: deps.env } : {}), ...deps.evaluator },
      (line) => lines.push(line),
      err,
    );
  } catch (error) { return fail(error instanceof Error ? error.message : String(error)); }
  // One compact line: loop evaluate pretty-prints, and the hub reads one line.
  let compact: string;
  try { compact = JSON.stringify(JSON.parse(lines.join("\n"))); }
  catch { return fail("the evaluator printed no JSON result"); }
  out(compact);
  return code;
}
