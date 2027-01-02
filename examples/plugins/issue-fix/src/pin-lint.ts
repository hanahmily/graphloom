// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The bytes a generated test is pinned with (docs/design-issue-fix-graph.md,
 * "Linted before a test is pinned"): the test as the profile's formatters and
 * its linters for test files (`lint`) leave it, made before the test is
 * proven, so that the proven bytes are ones the repository's checks accept.
 *
 * A linter judges a file where it lies (its package, its path rules), so with
 * a matching linter the file is written at its own path in a prepared,
 * read-only checkout of the candidate, formatted, linted and formatted again.
 * Only an exit the profile lists as findings (`findingsExit`), with output that
 * names the file, is a finding; anything else means the linter did not judge
 * the test, which is then pinned unlinted. Without a linter this is the
 * formatter's job on a copy (format.ts). Pure functions of evidence.
 */
import { MAX_CHECKOUT_WRITE_BYTES, type EvidenceRecord, type JobSpec, type StageId } from "@graphloom/sdk";
import { commandRuns, describeCommand, outputTail, producer, succeeded, type CommandRun } from "./evidence.js";
import { formatJob, formatOutcome } from "./format.js";
import { FORMAT_COMMAND_PREFIX, formattersFor, lintersFor, type LinterEntry, type ProfileData } from "./profile.js";

const PREFIX = `${FORMAT_COMMAND_PREFIX}-lint`;
/** The first command of a lint job: it writes the test at its own path, after the checkout's preparation ran. */
export const LINT_WRITE_COMMAND = `${PREFIX}-write`;
/** The last command of a lint job: the test as the formatters and the linters left it, in the job's report. */
export const LINT_READ_COMMAND = `${PREFIX}-read`;
/** The `i`th matching linter's command (from 0). */
export const lintCommandId = (i: number): string => `${PREFIX}-${i + 1}`;
const WRITE_SCRIPT = 'set -eu; mkdir -p -- "$(dirname -- "$1")"; printf "%s" "$2" > "$1"';
const READ_SCRIPT = 'cat -- "$1" > "$GRAPHLOOM_REPORT_FILE"';
/** How much of a linter's output a refusal keeps. */
const LINT_OUTPUT_CHARS = 2_000;

type LintProfile = Pick<ProfileData, "format" | "lint">;

const base = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
const dirOf = (path: string): string => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ".");
const lintArgv = (l: LinterEntry, path: string): string[] => l.argv.map((a) => a.split("{file}").join(path).split("{dir}").join(dirOf(path)));
const writeArgv = (path: string, content: string): string[] => ["sh", "-c", WRITE_SCRIPT, LINT_WRITE_COMMAND, path, content];

/**
 * Where a generated test stands before it is proven: `pending` until its
 * formatters and linters ran on exactly these bytes, `refused` with a linter's
 * findings, or `ready` with the bytes to prove and pin; `unlinted` says why a
 * linter that applies did not judge them.
 */
export type PinForm = { kind: "pending" } | { kind: "refused"; why: string; ref: string } | { kind: "ready"; text: string; unlinted?: string };

/** The job `pinForm` waits for: the formatter's alone (format.ts), or with a matching linter both on the file at its own path. */
export function pinFormJob(profile: LintProfile, stageId: StageId, path: string, content: string): JobSpec {
  const linters = lintersFor(profile, path);
  if (linters.length === 0) return formatJob(profile, stageId, path, content);
  const formatters = (step: string) => formattersFor(profile, path).map((f, i) => ({ id: `${PREFIX}-${step}-${i + 1}`, argv: f.argv.map((a) => a.split("{file}").join(path)), timeoutMs: 120_000 }));
  return {
    stageId,
    kind: "command",
    purpose: "check",
    readOnly: true,
    instruction: `Format and lint ${path} with the repository's own tools`,
    checkout: { from: "candidate" },
    input: {
      // Every command runs: what a failed formatter or linter means is judged below.
      continueOnFailure: true,
      commands: [
        { id: LINT_WRITE_COMMAND, argv: writeArgv(path, content), timeoutMs: 60_000 },
        ...formatters("before"),
        ...linters.map((l, i) => ({ id: lintCommandId(i), argv: lintArgv(l, path), timeoutMs: 600_000 })),
        // A linter's own fixes may leave the file unformatted.
        ...formatters("after"),
        { id: LINT_READ_COMMAND, argv: ["sh", "-c", READ_SCRIPT, LINT_READ_COMMAND, path], timeoutMs: 60_000 },
      ],
    },
  };
}

/** The newest lint job on exactly these bytes at `path` on the candidate `digest`: its commands in order. */
function lintRuns(evidence: EvidenceRecord[], path: string, content: string, digest: string | undefined): CommandRun[] | undefined {
  const key = (r: CommandRun) => `${r.checkout?.commit ?? ""}|${producer(r.record)?.operationId ?? ""}`;
  const wanted = writeArgv(path, content);
  let job: { key: string; runs: CommandRun[] } | undefined;
  for (const r of commandRuns(evidence)) {
    if (digest === undefined || r.record.candidateDigest !== digest || r.checkout?.from !== "candidate" || r.checkout.phase !== "run") continue;
    if (r.command.id === LINT_WRITE_COMMAND) {
      if (r.command.argv.length === wanted.length && r.command.argv.every((a, i) => a === wanted[i])) job = { key: key(r), runs: [r] };
    } else if (job !== undefined && r.command.id.startsWith(PREFIX) && key(r) === job.key) job.runs.push(r);
  }
  return job?.runs;
}

export function pinForm(evidence: EvidenceRecord[], profile: LintProfile, path: string, content: string, digest: string | undefined): PinForm {
  const linters = lintersFor(profile, path);
  if (linters.length === 0) {
    const outcome = formatOutcome(evidence, profile, path, content, digest);
    // A formatter that failed leaves the bytes as they came (format.ts).
    return outcome.kind === "pending" ? { kind: "pending" } : { kind: "ready", text: outcome.kind === "formatted" ? outcome.text : content };
  }
  const runs = lintRuns(evidence, path, content, digest);
  if (runs === undefined) return { kind: "pending" };
  const unlinted: string[] = [];
  const read = runs.find((r) => r.command.id === LINT_READ_COMMAND);
  if (runs.some((r) => r.checkout?.prepared !== true)) return { kind: "ready", text: content, unlinted: "the checkout to lint it in could not be prepared" };
  for (const [i, l] of linters.entries()) {
    const argv = lintArgv(l, path).join(" ");
    const run = runs.find((r) => r.command.id === lintCommandId(i));
    if (run === undefined) unlinted.push(`\`${argv}\` did not run`);
    else if (!succeeded(run.command)) {
      const c = run.command;
      const findings = c.timedOut !== true && c.aborted !== true && c.spawnError === undefined && c.exitCode !== null && (l.findingsExit ?? [1]).includes(c.exitCode);
      const output = `${c.stdoutTail}\n${c.stderrTail}`;
      if (findings && output.includes(base(path))) return { kind: "refused", why: `the repository's linter \`${argv}\` reports findings in ${path}:\n${outputTail(c, LINT_OUTPUT_CHARS)}`, ref: run.record.ref };
      unlinted.push(findings ? `\`${argv}\` reports findings but none that names the file` : `\`${argv}\` could not judge it (${describeCommand(c)})`);
    }
  }
  const note = unlinted.length > 0 ? { unlinted: unlinted.join("; ") } : {};
  const text = read !== undefined && succeeded(read.command) && read.command.report?.truncated !== true ? (read.command.report?.text ?? "") : "";
  const formatted = runs.every((r) => succeeded(r.command) || !/-(before|after)-\d+$/.test(r.command.id));
  // Bytes a formatter failed on, or that could not be read back whole, stand as they came.
  return { kind: "ready", text: formatted && text.trim() !== "" && Buffer.byteLength(text, "utf8") <= MAX_CHECKOUT_WRITE_BYTES ? text : content, ...note };
}
