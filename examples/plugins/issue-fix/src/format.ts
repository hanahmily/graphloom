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
import { checkoutWriteDigest, type EvidenceRecord, type JobSpec, type StageId } from "@graphloom/sdk";
import { commandRuns, describeCommand, succeeded } from "./evidence.js";
import { FORMAT_COMMAND_PREFIX, formattersFor, type FormatterEntry, type ProfileData } from "./profile.js";

/** The read-back command of a formatter job: it copies the formatted file to the report. */
export const FORMAT_READ_COMMAND = `${FORMAT_COMMAND_PREFIX}-read`;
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

/** The formatter job for `content` as the file `path`: each matching formatter on a copy, then the copy read back. */
export function formatJob(profile: Pick<ProfileData, "format">, stageId: StageId, path: string, content: string): JobSpec {
  const copy = formatPath(path, content);
  const formatters = formattersFor(profile, path);
  return {
    stageId,
    kind: "command",
    purpose: "check",
    readOnly: true,
    instruction: `Format ${path} with the repository's formatter`,
    checkout: { from: "candidate", write: [{ path: copy, content }] },
    input: {
      commands: [
        ...formatters.map((f, i) => ({ id: `${FORMAT_COMMAND_PREFIX}-${i + 1}`, argv: argvFor(f, copy), timeoutMs: 120_000 })),
        { id: FORMAT_READ_COMMAND, argv: ["sh", "-c", READ_SCRIPT, FORMAT_READ_COMMAND, copy], timeoutMs: 60_000 },
      ],
    },
  };
}

/**
 * The formatted form of `content` as the file `path`: `none` when no
 * formatter applies, `pending` until a formatter job ran on exactly these
 * bytes, `failed` when a formatter or the read-back failed (the content then
 * stands as it is), `formatted` with the formatter's output.
 */
export type FormatOutcome = { kind: "none" } | { kind: "pending" } | { kind: "failed"; why: string } | { kind: "formatted"; text: string };

export function formatOutcome(evidence: EvidenceRecord[], profile: Pick<ProfileData, "format">, path: string, content: string): FormatOutcome {
  const formatters = formattersFor(profile, path);
  if (formatters.length === 0) return { kind: "none" };
  const copy = formatPath(path, content);
  const wanted = checkoutWriteDigest(content);
  const expected = formatters.map((f, i) => ({ id: `${FORMAT_COMMAND_PREFIX}-${i + 1}`, argv: argvFor(f, copy) }));
  const read = { id: FORMAT_READ_COMMAND, argv: ["sh", "-c", READ_SCRIPT, FORMAT_READ_COMMAND, copy] };
  // Every run in a checkout that had exactly this content written at the copy's path, newest last.
  const runs = commandRuns(evidence).filter((r) => {
    if (r.checkout?.from !== "candidate" || r.checkout.phase !== "run") return false;
    const written = r.checkout.written ?? [];
    return written.length === 1 && written[0]!.path === copy && written[0]!.digest === wanted;
  });
  const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
  let outcome: FormatOutcome = { kind: "pending" };
  for (const r of runs) {
    const step = [...expected, read].find((c) => c.id === r.command.id && same(c.argv, r.command.argv));
    if (step === undefined) continue;
    if (r.checkout?.prepared !== true) {
      outcome = { kind: "failed", why: `the checkout to format ${path} in could not be prepared` };
    } else if (!succeeded(r.command)) {
      outcome = { kind: "failed", why: `${step.id === FORMAT_READ_COMMAND ? "reading back" : `\`${step.argv.join(" ")}\` on`} a copy of ${path} failed (${describeCommand(r.command)})` };
    } else if (step === read) {
      // The read runs only once every formatter before it in the same checkout succeeded.
      const report = r.command.report;
      outcome = report?.truncated === true ? { kind: "failed", why: `${path} formatted is larger than the report can hold` } : { kind: "formatted", text: report?.text ?? "" };
    }
  }
  if (outcome.kind !== "pending") return outcome;
  // The formatter's own output, read back from a run on other bytes for the same file: formatting it again changes nothing.
  for (const r of commandRuns(evidence, FORMAT_READ_COMMAND)) {
    if (r.checkout?.phase !== "run" || r.checkout.prepared !== true || !succeeded(r.command) || r.command.report?.truncated === true) continue;
    if ((r.command.report?.text ?? "") !== content) continue;
    const at = r.command.argv[4];
    const written = r.checkout.written ?? [];
    if (written.length === 1 && at !== undefined && written[0]!.path === at && isCopyOf(at, path)) return { kind: "formatted", text: content };
  }
  return outcome;
}

/** `content` as the formatter leaves it, when a formatter ran on it; else as it is. */
export function formattedContent(evidence: EvidenceRecord[], profile: Pick<ProfileData, "format">, path: string, content: string): string {
  const outcome = formatOutcome(evidence, profile, path, content);
  return outcome.kind === "formatted" ? outcome.text : content;
}
