// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Formatting and pinned tests (docs/design-issue-fix-graph.md, "Formatting and
 * pinned tests"): the profile's `format` entries run as a read-only command
 * job on a copy of a file's content, in a prepared checkout of the candidate,
 * and the formatted bytes come back in the job's report. The graph formats an
 * arbiter's proof test before it runs and pins it, and compares a pinned
 * regression test with the change's file by their formatted forms. Pure
 * functions of evidence: a content's formatted form is the newest such run on
 * exactly its bytes.
 */
import { checkoutWriteDigest, type JobSpec, type EvidenceRecord, type StageId } from "@graphloom/sdk";
import { commandRuns, describeCommand, producer, succeeded, type CommandRun } from "./evidence.js";
import { FORMAT_COMMAND_PREFIX, formattersFor, type FormatterEntry, type ProfileData } from "./profile.js";

/** The first command of a formatter job: it writes the copy to format, after the checkout's preparation ran. */
export const FORMAT_WRITE_COMMAND = `${FORMAT_COMMAND_PREFIX}-write`;
/** The last command of a formatter job: it copies the formatted file to the report. */
export const FORMAT_READ_COMMAND = `${FORMAT_COMMAND_PREFIX}-read`;
// A proof test may go to a directory the candidate does not have yet: create it, as a checkout's own `write` would.
const WRITE_SCRIPT = 'set -eu; [ ! -e "$1" ] || { echo "$1 already exists" >&2; exit 1; }; mkdir -p -- "$(dirname -- "$1")"; printf "%s" "$2" > "$1"';
const READ_SCRIPT = 'cat -- "$1" > "$GRAPHLOOM_REPORT_FILE"';

/**
 * Where a content is formatted: beside `path`, under a name of its own that
 * keeps the file's base name (and so its extension, which a formatter may
 * read), so the copy never collides with the file the candidate already has.
 */
export function formatPath(path: string, content: string): string {
  const slash = path.lastIndexOf("/");
  const dir = slash >= 0 ? path.slice(0, slash + 1) : "";
  const digest = checkoutWriteDigest(content).replace(/^sha256:/, "").slice(0, 12);
  return `${dir}graphloom-format-${digest}-${path.slice(slash + 1)}`;
}

/** Whether `copy` is a formatter copy (formatPath) of the file `path`, of any content. */
function isCopyOf(copy: string, path: string): boolean {
  const slash = path.lastIndexOf("/");
  const dir = slash >= 0 ? path.slice(0, slash + 1) : "";
  const prefix = `${dir}graphloom-format-`;
  const suffix = `-${path.slice(slash + 1)}`;
  return copy.startsWith(prefix) && copy.endsWith(suffix) && /^[0-9a-f]{12}$/.test(copy.slice(prefix.length, copy.length - suffix.length));
}

const argvFor = (f: FormatterEntry, file: string): string[] => f.argv.map((a) => a.split("{file}").join(file));
const writeArgv = (copy: string, content: string): string[] => ["sh", "-c", WRITE_SCRIPT, FORMAT_WRITE_COMMAND, copy, content];
const readArgv = (copy: string): string[] => ["sh", "-c", READ_SCRIPT, FORMAT_READ_COMMAND, copy];

/**
 * The formatter job for `content` as the file `path`, in a prepared checkout of
 * the candidate: write a copy (a command, not the checkout's own `write`, so the
 * copy is not there while the profile's preparation runs and cannot break a
 * preparation that compiles the package), run each matching formatter on it,
 * read it back.
 */
export function formatJob(profile: Pick<ProfileData, "format">, stageId: StageId, path: string, content: string): JobSpec {
  const copy = formatPath(path, content);
  const formatters = formattersFor(profile, path);
  return {
    stageId,
    kind: "command",
    purpose: "check",
    readOnly: true,
    instruction: `Format ${path} with the repository's formatter`,
    checkout: { from: "candidate" },
    input: {
      commands: [
        { id: FORMAT_WRITE_COMMAND, argv: writeArgv(copy, content), timeoutMs: 60_000 },
        ...formatters.map((f, i) => ({ id: `${FORMAT_COMMAND_PREFIX}-${i + 1}`, argv: argvFor(f, copy), timeoutMs: 120_000 })),
        { id: FORMAT_READ_COMMAND, argv: readArgv(copy), timeoutMs: 60_000 },
      ],
    },
  };
}

/**
 * The formatted form of `content` as the file `path` on the candidate
 * `digest` (the formatter's configuration and version are the candidate's):
 * `none` when no formatter applies, `pending` until a formatter job ran on
 * exactly these bytes there, `failed` when a formatter or the read-back failed
 * (the content then stands as it is), `formatted` with the formatter's output.
 */
export type FormatOutcome = { kind: "none" } | { kind: "pending" } | { kind: "failed"; why: string } | { kind: "formatted"; text: string };

/** The records of one checkout job: the same candidate, checkout commit and operation. */
const jobKey = (r: CommandRun): string => `${r.record.candidateDigest ?? ""}|${r.checkout?.commit ?? ""}|${producer(r.record)?.operationId ?? ""}`;

/** The formatter jobs' records on `digest`, each job's commands in order. */
function formatterJobs(evidence: EvidenceRecord[], digest: string | undefined): Array<{ copy: string; content: string; runs: CommandRun[] }> {
  const jobs: Array<{ key: string; copy: string; content: string; runs: CommandRun[] }> = [];
  for (const r of commandRuns(evidence)) {
    if (digest === undefined || r.record.candidateDigest !== digest || r.checkout?.from !== "candidate" || r.checkout.phase !== "run") continue;
    const argv = r.command.argv;
    if (r.command.id === FORMAT_WRITE_COMMAND && argv.length === 6 && argv[2] === WRITE_SCRIPT && argv[3] === FORMAT_WRITE_COMMAND) {
      jobs.push({ key: jobKey(r), copy: argv[4]!, content: argv[5]!, runs: [r] });
      continue;
    }
    const open = [...jobs].reverse().find((j) => j.key === jobKey(r));
    if (open !== undefined && r.command.id.startsWith(FORMAT_COMMAND_PREFIX)) open.runs.push(r);
  }
  return jobs;
}

export function formatOutcome(evidence: EvidenceRecord[], profile: Pick<ProfileData, "format">, path: string, content: string, digest: string | undefined): FormatOutcome {
  const formatters = formattersFor(profile, path);
  if (formatters.length === 0) return { kind: "none" };
  const copy = formatPath(path, content);
  const expected = [...formatters.map((f, i) => ({ id: `${FORMAT_COMMAND_PREFIX}-${i + 1}`, argv: argvFor(f, copy) })), { id: FORMAT_READ_COMMAND, argv: readArgv(copy) }];
  const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
  const jobs = formatterJobs(evidence, digest);
  let outcome: FormatOutcome = { kind: "pending" };
  for (const job of jobs) {
    if (job.copy !== copy || job.content !== content) continue;
    for (const r of job.runs) {
      const step = r.command.id === FORMAT_WRITE_COMMAND ? { id: FORMAT_WRITE_COMMAND, argv: r.command.argv } : expected.find((c) => c.id === r.command.id && same(c.argv, r.command.argv));
      if (step === undefined) continue;
      if (r.checkout?.prepared !== true) {
        outcome = { kind: "failed", why: `the checkout to format ${path} in could not be prepared` };
      } else if (!succeeded(r.command)) {
        outcome = { kind: "failed", why: `${step.id === FORMAT_READ_COMMAND ? "reading back" : step.id === FORMAT_WRITE_COMMAND ? "writing" : `\`${step.argv.join(" ")}\` on`} a copy of ${path} failed (${describeCommand(r.command)})` };
        break;
      } else if (step.id === FORMAT_READ_COMMAND) {
        // The read runs only once the write and every formatter before it in the same checkout succeeded.
        const report = r.command.report;
        outcome = report?.truncated === true ? { kind: "failed", why: `${path} formatted is larger than the report can hold` } : { kind: "formatted", text: report?.text ?? "" };
      }
    }
  }
  if (outcome.kind !== "pending") return outcome;
  // The formatter's own output on this candidate, read back from a run on other bytes for the same file: formatting it again changes nothing.
  for (const job of jobs) {
    if (!isCopyOf(job.copy, path)) continue;
    const read = job.runs.find((r) => r.command.id === FORMAT_READ_COMMAND && same(r.command.argv, readArgv(job.copy)));
    if (read !== undefined && read.checkout?.prepared === true && succeeded(read.command) && read.command.report?.truncated !== true && (read.command.report?.text ?? "") === content) return { kind: "formatted", text: content };
  }
  return outcome;
}

/** `content` as the formatter leaves it on the candidate `digest`, when a formatter ran on it there; else as it is. */
export function formattedContent(evidence: EvidenceRecord[], profile: Pick<ProfileData, "format">, path: string, content: string, digest: string | undefined): string {
  const outcome = formatOutcome(evidence, profile, path, content, digest);
  return outcome.kind === "formatted" ? outcome.text : content;
}
