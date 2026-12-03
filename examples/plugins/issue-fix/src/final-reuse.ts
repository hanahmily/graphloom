// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Reusing a passed final check while its inputs are unchanged
 * (docs/design-issue-fix-graph.md, "Reusing a passed final check"). A final
 * command that declares `inputs` has an input digest per candidate: the files
 * its globs match, with the command's own definition and the job's `PATH`,
 * computed by a read-only diagnostic job in the worktree. A candidate with no
 * final run of its own reuses, for each final command, the latest run among
 * earlier candidates with the same input digest, when that run passed.
 */
import { createHash } from "node:crypto";
import type { EnvironmentCommand, EvidenceRecord, JobSpec } from "@graphloom/sdk";
import { REVIEW_STAGE } from "./constants.js";
import { commandRuns, succeeded, type CommandRun } from "./evidence.js";
import { finalCommands, finalReusable, type Profile, type ProfileCommand } from "./profile.js";

/** The command id of a final command's input digest. */
export const inputsCommandId = (id: string): string => `final-inputs-${id}`;

/**
 * The digest program, run with the plugin host's Node: its arguments are the
 * definition digest, then the globs. It lists the files Git tracks or does not
 * ignore that the globs match (the graph's own `.graphloom/` left out) and
 * hashes each one's path, kind and content, with the definition and `PATH`.
 */
export const INPUTS_SCRIPT = [
  'const { execFileSync } = require("node:child_process");',
  'const fs = require("node:fs");',
  'const crypto = require("node:crypto");',
  "const [definition, ...globs] = process.argv.slice(1);",
  'const specs = globs.map((g) => (g.startsWith("!") ? `:(glob,exclude)${g.slice(1)}` : `:(glob)${g}`));',
  'specs.push(":(exclude).graphloom");',
  'const out = execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.quotePath=false", "ls-files", "-z", "-c", "-o", "--exclude-standard", "--", ...specs], { maxBuffer: 256 * 1024 * 1024 });',
  'const files = [...new Set(out.toString("utf8").split("\\0").filter((f) => f !== ""))].sort();',
  'const h = crypto.createHash("sha256");',
  'h.update(`definition\\0${definition}\\0path\\0${process.env.PATH ?? ""}\\0`);',
  "for (const f of files) {",
  "  let fp;",
  "  let st;",
  "  try { st = fs.lstatSync(f); } catch { st = undefined; }",
  '  if (st === undefined) fp = "missing";',
  '  else if (st.isSymbolicLink()) fp = `link:${fs.readlinkSync(f)}`;',
  '  else if (st.isFile()) fp = `${(st.mode & 0o111) !== 0 ? "exec" : "file"}:${crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex")}`;',
  // A submodule is listed by its gitlink: its checked-out commit is what the command sees; one that cannot be read fails the digest, so nothing is reused.
  '  else if (st.isDirectory()) fp = `commit:${execFileSync("git", ["-C", f, "rev-parse", "HEAD"]).toString("utf8").trim()}`;',
  '  else throw new Error(`${f}: not a file, link or submodule`);',
  "  h.update(`${f}\\0${fp}\\0`);",
  "}",
  'process.stdout.write(`digest=${h.digest("hex")}\\nfiles=${files.length}\\n`);',
].join("\n");

/** Canonical JSON: keys sorted at every level. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>)
      .sort()
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/** SHA-256 of the command's definition as the profile states it: every field of its entry. */
export const definitionDigest = (c: ProfileCommand): string => createHash("sha256").update(canonical(c)).digest("hex");

/** The command that computes `c`'s input digest in the worktree. */
export function inputsCommand(c: ProfileCommand, node: string = process.execPath): EnvironmentCommand {
  return { id: inputsCommandId(c.id), argv: [node, "-e", INPUTS_SCRIPT, "--", definitionDigest(c), ...(c.inputs ?? [])], timeoutMs: 300_000 };
}

/** The read-only diagnostic job that computes every final command's input digest on the current candidate. */
export function inputsJob(profile: Profile): JobSpec {
  return {
    stageId: REVIEW_STAGE,
    kind: "command",
    purpose: "diagnostic",
    readOnly: true,
    instruction: "Digest the final checks' declared inputs (read only)",
    input: { commands: finalCommands(profile).map((c) => inputsCommand(c)), continueOnFailure: true },
  };
}

/** The input digest a run of `final-inputs-<id>` printed; undefined when it failed or printed none. */
function printedDigest(run: CommandRun): string | undefined {
  if (!succeeded(run.command)) return undefined;
  return /^digest=([0-9a-f]{64})$/m.exec(run.command.stdoutTail)?.[1];
}

/** The input digest of `c` on candidate `digest`: its latest digest run there. */
export function inputDigest(evidence: EvidenceRecord[], id: string, digest: string | undefined): { digest?: string; run?: CommandRun } {
  if (digest === undefined) return {};
  const run = commandRuns(evidence, inputsCommandId(id))
    .filter((r) => r.record.candidateDigest === digest && r.checkout === undefined)
    .at(-1);
  return run === undefined ? {} : { run, ...(printedDigest(run) !== undefined ? { digest: printedDigest(run)! } : {}) };
}

/** Whether the input digest job ran on `digest` (passed or not): the graph decides on reuse only after it. */
export function inputsComputed(profile: Profile, evidence: EvidenceRecord[], digest: string | undefined): boolean {
  return finalCommands(profile).every((c) => inputDigest(evidence, c.id, digest).run !== undefined);
}

/** A final run that another candidate's input digest makes count here. */
export interface ReusedRun {
  run: CommandRun;
  /** The current candidate's input digest record: current evidence a reuse rests on. */
  inputs: CommandRun;
  inputDigest: string;
}

/**
 * The final run of `c` that the current candidate `digest` reuses: the latest
 * final run, on any other candidate, whose input digest equals this one's;
 * undefined when the profile does not reuse, this candidate has no input
 * digest, it has a final run of its own, or there is no such run. The caller
 * judges whether that run passed: a failure is never reused, and an older pass
 * behind it does not count.
 */
export function reuseCandidate(profile: Profile, all: EvidenceRecord[], c: ProfileCommand, digest: string | undefined, finalRunOn: (d: string) => CommandRun | undefined): ReusedRun | undefined {
  if (!finalReusable(profile) || digest === undefined) return undefined;
  const here = inputDigest(all, c.id, digest);
  if (here.digest === undefined || here.run === undefined) return undefined;
  // Every candidate with a final run of this command, latest run first.
  const runs = commandRuns(all, c.id)
    .filter((r) => r.checkout?.from === "candidate" && r.checkout.phase === "run" && r.record.candidateDigest !== undefined && r.record.candidateDigest !== digest)
    .reverse();
  for (const run of runs) {
    const d = run.record.candidateDigest!;
    // Only the latest final run of that candidate speaks for it.
    if (finalRunOn(d)?.record.ref !== run.record.ref) continue;
    if (inputDigest(all, c.id, d).digest !== here.digest) continue;
    return { run, inputs: here.run, inputDigest: here.digest };
  }
  return undefined;
}

/** How a reused run is named: in validator reasons, decision reasons and the pull request. */
export function describeReuse(id: string, reused: ReusedRun): string {
  return `${id}: reused the pass of ${reused.run.record.ref} on candidate ${reused.run.record.candidateDigest!.slice(0, 12)} (inputs ${reused.inputDigest.slice(0, 12)} unchanged)`;
}
