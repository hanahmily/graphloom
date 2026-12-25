// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { EvidenceRecord } from "@graphloom/sdk";
import { CODING_AGENT, GET_ISSUE, LIST_ISSUE_COMMENTS } from "./constants.js";
import { textCut, type TextCut } from "./kit/textcut.js";

/** Who produced a piece of evidence; the controller attaches it to job evidence. */
export interface Producer {
  operationId: string;
  stageId: string;
  purpose: string;
  readOnly: boolean;
  kind: string;
  executorId?: string;
  /** The job's own `tag`, copied by the controller: what the job was given. */
  tag?: string;
}

export interface CommandOutcome {
  id: string;
  argv: string[];
  exitCode: number | null;
  timedOut?: boolean;
  aborted?: boolean;
  spawnError?: string;
  stdoutTail: string;
  stderrTail: string;
  report?: { text: string; truncated: boolean };
}

/** Where a checkout job ran (see the controller's CheckoutRecord). */
export interface CheckoutRecord {
  from: "candidate" | "base";
  base: string;
  commit: string;
  paths: string[];
  prepared: boolean;
  mutations: string[];
  phase: "prepare" | "run";
  /** True when a `from: "candidate"` checkout's own revert patch was applied. */
  reverted?: boolean;
  /** Paths the revert patch touches, present whenever `reverted` is true. */
  revertedPaths?: string[];
  /** Git's message when the revert patch did not apply to the candidate; no command ran. */
  revertError?: string;
  /** The revert patch text that did not apply. */
  revertPatch?: string;
  /** Files the job added to the checkout (`CheckoutSpec.write`), each with `sha256:<hex>` of its content. */
  written?: Array<{ path: string; digest: string; bytes: number }>;
}

export interface CommandRun {
  record: EvidenceRecord;
  command: CommandOutcome;
  checkout?: CheckoutRecord;
}

export interface Issue {
  number: number;
  title: string;
  state: string;
  url: string;
  body: string;
  labels: string[];
  /** Where the GitHub read cut the body; absent when it is whole (kit/textcut.ts). */
  cut?: TextCut;
}

export interface IssueComment {
  author: string | null;
  createdAt: string | null;
  body: string;
  /** Where the GitHub read cut the comment; absent when it is whole. */
  cut?: TextCut;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export function producer(e: EvidenceRecord): Producer | undefined {
  const p = object(object(e.payload)?.producer);
  return p !== undefined && typeof p.operationId === "string" ? (p as unknown as Producer) : undefined;
}

const SEQUENCED_REF = /^ev-g\d+-(\d+)-/;

/**
 * A validator's `history` and `evidence` back in the order the run recorded
 * them. The controller passes the superseded candidates' records first, then
 * the live candidate's with every record that names no candidate (an
 * operator's approval among them), so concatenating the two can put an older
 * record after a newer one. The controller's evidence refs carry the run's
 * record sequence (`ev-g<generation>-<seq>-…`); when every ref does, the
 * records are sorted by it, otherwise they are left as given.
 */
export function chronological(evidence: EvidenceRecord[]): EvidenceRecord[] {
  const seqs = evidence.map((e) => SEQUENCED_REF.exec(e.ref)?.[1]);
  if (seqs.some((s) => s === undefined)) return evidence;
  return evidence.map((e, i) => ({ e, seq: Number(seqs[i]) })).sort((a, b) => a.seq - b.seq).map(({ e }) => e);
}

/** Evidence for the given accepted candidate identity, or carrying no candidate identity at all (e.g. environment checks). */
export function forIdentity(evidence: EvidenceRecord[], identity: string | undefined): EvidenceRecord[] {
  return evidence.filter((e) => e.candidateDigest === undefined || e.candidateDigest === identity);
}

/** Command results, oldest first, optionally only those with `id`. */
export function commandRuns(evidence: EvidenceRecord[], id?: string): CommandRun[] {
  const runs: CommandRun[] = [];
  for (const record of evidence) {
    if (record.kind !== "command") continue;
    const payload = object(record.payload);
    const command = object(payload?.command);
    if (command === undefined || typeof command.id !== "string" || (id !== undefined && command.id !== id)) continue;
    if (object(payload?.environment) !== undefined) continue;
    const checkout = object(payload?.checkout) as CheckoutRecord | undefined;
    runs.push({ record, command: command as unknown as CommandOutcome, ...(checkout !== undefined ? { checkout } : {}) });
  }
  return runs;
}

/** The last line the latest passing run of environment check `id` printed. */
export function environmentOutput(evidence: EvidenceRecord[], id: string): string | undefined {
  return environmentStdout(evidence, id)?.trim().split("\n").at(-1)?.trim() || undefined;
}

/** What the latest run of environment check `id` printed, when it passed; undefined when it failed or never ran. */
export function environmentStdout(evidence: EvidenceRecord[], id: string): string | undefined {
  for (const record of [...evidence].reverse()) {
    const payload = object(record.payload);
    const command = object(payload?.command) as CommandOutcome | undefined;
    if (record.kind !== "command" || object(payload?.environment) === undefined || command?.id !== id) continue;
    if (!succeeded(command)) return undefined;
    return String(command.stdoutTail ?? "");
  }
  return undefined;
}

/**
 * The latest run of `id` bound to `digest` in a plain checkout of `from`,
 * after preparation. Excludes a `from: "candidate"` checkout whose own
 * revert patch was applied — that is a distinct kind of evidence (see
 * `latestRevertedCheckoutRun`), and the regression command id is shared
 * between a real GREEN run and a reverted RED retry on the same digest.
 */
export function latestCheckoutRun(
  evidence: EvidenceRecord[],
  id: string,
  from: CheckoutRecord["from"],
  digest: string | undefined,
  argv?: readonly string[],
): CommandRun | undefined {
  return commandRuns(evidence, id)
    .filter((r) => r.checkout?.from === from && r.checkout.reverted !== true && r.checkout.phase === "run" && digest !== undefined && r.record.candidateDigest === digest && ranArgv(r, argv))
    .at(-1);
}

/**
 * Whether `run` executed exactly `argv`, when one is given. A regression run
 * names its test only in its argv, and the workspace digest does not change
 * when a decision record renames the test, so evidence for one test must not
 * stand for another on the same candidate.
 */
export function ranArgv(run: CommandRun, argv: readonly string[] | undefined): boolean {
  return argv === undefined || (Array.isArray(run.command.argv) && run.command.argv.length === argv.length && run.command.argv.every((a, i) => a === argv[i]));
}

/**
 * The latest run of `id` bound to `digest` in a checkout of the full
 * candidate with its own revert patch applied: undoing one specific,
 * already-identified behavioral change while keeping everything else the
 * candidate has, including earlier-round infrastructure a later test may
 * depend on to even build.
 */
export function latestRevertedCheckoutRun(
  evidence: EvidenceRecord[],
  id: string,
  digest: string | undefined,
  argv?: readonly string[],
  after?: EvidenceRecord,
): CommandRun | undefined {
  return commandRuns(evidence, id)
    .filter((r) => r.checkout?.from === "candidate" && r.checkout.reverted === true && r.checkout.phase === "run" && digest !== undefined && r.record.candidateDigest === digest && ranArgv(r, argv))
    .filter((r) => after === undefined || recordedAfter(evidence, r.record, after))
    .at(-1);
}

/**
 * Whether `record` was recorded after `than`: by the run's record sequence in
 * their refs when both carry one, else by their position in `evidence`.
 */
export function recordedAfter(evidence: EvidenceRecord[], record: EvidenceRecord, than: EvidenceRecord): boolean {
  const a = SEQUENCED_REF.exec(record.ref)?.[1];
  const b = SEQUENCED_REF.exec(than.ref)?.[1];
  if (a !== undefined && b !== undefined) return Number(a) > Number(b);
  return evidence.indexOf(record) > evidence.indexOf(than);
}

/** A path as Git quotes it (`"a/x\"y"`, C escapes, octal bytes), decoded; any other text as it is. */
export function unquoteGitPath(name: string): string {
  if (name.length < 2 || !name.startsWith('"') || !name.endsWith('"')) return name;
  const bytes: number[] = [];
  const body = name.slice(1, -1);
  const escapes: Record<string, number> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '"': 34, "\\": 92 };
  for (let i = 0; i < body.length; i += 1) {
    const c = body[i]!;
    if (c !== "\\") {
      bytes.push(...Buffer.from(c, "utf8"));
      continue;
    }
    const next = body[i + 1] ?? "";
    const octal = /^[0-7]{3}/.exec(body.slice(i + 1));
    if (octal !== null) {
      bytes.push(parseInt(octal[0], 8));
      i += 3;
    } else {
      bytes.push(escapes[next] ?? next.charCodeAt(0));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

/**
 * The files a unified diff names, as `git apply` (`-p1`) would touch them:
 * both sides of every `diff --git` header, and the `---`/`+++` header pair of a
 * patch written without one (`/dev/null` left out). Hunk lines are skipped by
 * their counts, so a removed line that starts with `--` is never read as a header.
 */
export function patchPaths(patch: string): string[] {
  const paths = new Set<string>();
  const strip = (header: string): string | undefined => {
    const name = unquoteGitPath(header.replace(/\t.*$/, "").trim());
    if (name === "/dev/null" || name === "") return undefined;
    const slash = name.indexOf("/");
    return slash < 0 ? name : name.slice(slash + 1);
  };
  const lines = patch.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const git = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    const quoted = /^diff --git ("(?:[^"\\]|\\.)*"|a\/\S+) ("(?:[^"\\]|\\.)*"|b\/\S+)$/.exec(line);
    if (git !== null && quoted === null) {
      paths.add(git[1]!);
      paths.add(git[2]!);
      continue;
    }
    if (quoted !== null) {
      for (const side of [strip(quoted[1]!), strip(quoted[2]!)]) if (side !== undefined) paths.add(side);
      continue;
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (hunk !== null) {
      let old = hunk[1] === undefined ? 1 : Number(hunk[1]);
      let added = hunk[2] === undefined ? 1 : Number(hunk[2]);
      while ((old > 0 || added > 0) && i + 1 < lines.length) {
        const next = lines[i + 1]!;
        if (next.startsWith("\\")) {
          i += 1;
          continue;
        }
        if (next.startsWith("-")) old -= 1;
        else if (next.startsWith("+")) added -= 1;
        else if (next.startsWith(" ") || next === "") {
          old -= 1;
          added -= 1;
        } else break;
        i += 1;
      }
      continue;
    }
    if (line.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ")) {
      for (const side of [strip(line.slice(4)), strip(lines[i + 1]!.slice(4))]) if (side !== undefined) paths.add(side);
      i += 1;
    }
  }
  return [...paths].sort();
}

/**
 * The latest report, bound to `digest`, that a revert patch did not apply to
 * the candidate, with the patch text that failed.
 */
export function latestRevertFailure(evidence: EvidenceRecord[], digest: string | undefined): { error: string; patch: string | undefined } | undefined {
  for (const record of [...evidence].reverse()) {
    if (digest === undefined || record.candidateDigest !== digest) continue;
    const checkout = object(object(record.payload)?.checkout) as CheckoutRecord | undefined;
    if (checkout?.revertError === undefined) continue;
    return { error: checkout.revertError, patch: checkout.revertPatch };
  }
  return undefined;
}

/** Git's message for the latest report, bound to `digest`, that exactly `patch` did not apply to the candidate, or undefined. */
export function revertFailureOf(evidence: EvidenceRecord[], digest: string, patch: string): string | undefined {
  for (const record of [...evidence].reverse()) {
    if (record.candidateDigest !== digest) continue;
    const checkout = object(object(record.payload)?.checkout) as CheckoutRecord | undefined;
    if (checkout?.revertError !== undefined && checkout.revertPatch === patch) return checkout.revertError;
  }
  return undefined;
}

/**
 * The latest run of `id` in the same checkout as `run`: the same candidate
 * digest and checkout base. A profile's checks may run as more than one job
 * (the cheap tier, then the full tier), so the job's operation does not
 * identify them; the candidate does.
 */
export function sameCheckoutJob(evidence: EvidenceRecord[], run: CommandRun, id: string): CommandRun | undefined {
  return commandRuns(evidence, id)
    .filter(
      (r) =>
        r.record.candidateDigest === run.record.candidateDigest &&
        r.checkout?.base === run.checkout?.base &&
        r.checkout?.from === run.checkout?.from &&
        r.checkout?.reverted !== true &&
        r.checkout?.phase === "run",
    )
    .at(-1);
}

export function succeeded(command: CommandOutcome): boolean {
  return command.exitCode === 0 && command.timedOut !== true && command.aborted !== true && command.spawnError === undefined;
}

export function describeCommand(command: CommandOutcome): string {
  if (command.spawnError !== undefined) return `${command.id} could not start: ${command.spawnError}`;
  if (command.timedOut === true) return `${command.id} timed out`;
  if (command.aborted === true) return `${command.id} was aborted`;
  return `${command.id} exited ${command.exitCode ?? "on a signal"}`;
}

/**
 * The last lines of a command's output, for a correction or a reviewer.
 * `reportOutput` picks the report's own error messages (the profile's
 * regression runner reads its format); without it the report is left out.
 */
export function outputTail(command: CommandOutcome, maxChars = 3_000, reportOutput?: (report: string) => string): string {
  const reported = command.report !== undefined && reportOutput !== undefined ? reportOutput(command.report.text) : "";
  const text = [reported, command.stderrTail, command.stdoutTail].filter((t) => t.trim().length > 0).join("\n");
  return text.length <= maxChars ? text : `…${text.slice(text.length - maxChars)}`;
}

export interface AgentRun {
  record: EvidenceRecord;
  producer: Producer;
  status: string;
  output: unknown;
}

/** Coding-agent results for `stageId` and `purpose`, oldest first. */
export function agentRuns(evidence: EvidenceRecord[], stageId: string, purpose: string): AgentRun[] {
  const runs: AgentRun[] = [];
  for (const record of evidence) {
    const p = producer(record);
    if (p === undefined || p.stageId !== stageId || p.purpose !== purpose) continue;
    if (p.executorId !== undefined && p.executorId !== CODING_AGENT.id) continue;
    const agent = object(object(record.payload)?.codingAgent);
    if (agent !== undefined) {
      runs.push({ record, producer: p, status: String(agent.status), output: agent.output });
      continue;
    }
    // A contract-valid "review" result flattens to the validated output itself,
    // producer reattached as a sibling (packages/controller/src/loop.ts's
    // classifyAgentResult) — this only ever happens for a completed result;
    // an invalid one always keeps the codingAgent wrapper above.
    if (record.kind === "review") {
      const { producer: _producer, ...output } = object(record.payload) ?? {};
      runs.push({ record, producer: p, status: "completed", output });
    }
  }
  return runs;
}

/** The issue snapshot the run read; `number` picks one by number, absent the newest one read. */
export function issueSnapshot(evidence: EvidenceRecord[], number?: number): { record: EvidenceRecord; issue: Issue } | undefined {
  for (const record of [...evidence].reverse()) {
    if (producer(record)?.executorId !== GET_ISSUE.id) continue;
    const item = object(object(object(record.payload)?.github)?.item);
    if (item === undefined || (number !== undefined && item.number !== number)) continue;
    const labels = Array.isArray(item.labels) ? item.labels.filter((l): l is string => typeof l === "string") : [];
    const cut = textCut(item);
    return {
      record,
      issue: {
        number: number ?? Number(item.number),
        title: String(item.title ?? ""),
        state: String(item.state ?? ""),
        url: String(item.url ?? ""),
        body: String(item.body ?? ""),
        labels,
        ...(cut !== undefined ? { cut } : {}),
      },
    };
  }
  return undefined;
}

export function issueComments(evidence: EvidenceRecord[]): { record: EvidenceRecord; comments: IssueComment[]; complete: boolean } | undefined {
  for (const record of [...evidence].reverse()) {
    if (producer(record)?.executorId !== LIST_ISSUE_COMMENTS.id) continue;
    const github = object(object(record.payload)?.github);
    const items = github?.items;
    if (!Array.isArray(items)) continue;
    return {
      record,
      complete: object(github?.page)?.complete === true,
      comments: items.map((raw) => {
        const c = object(raw) ?? {};
        const cut = textCut(c);
        return {
          author: typeof c.author === "string" ? c.author : null,
          createdAt: typeof c.createdAt === "string" ? c.createdAt : null,
          body: String(c.body ?? ""),
          ...(cut !== undefined ? { cut } : {}),
        };
      }),
    };
  }
  return undefined;
}

export function latestFile(evidence: EvidenceRecord[], path: string, digest: string | undefined): { record: EvidenceRecord; bytes: string } | undefined {
  for (const record of [...evidence].reverse()) {
    const payload = object(record.payload);
    if (record.kind !== "file" || payload?.path !== path) continue;
    if (digest !== undefined && record.candidateDigest !== digest) continue;
    return { record, bytes: String(payload.bytes ?? "") };
  }
  return undefined;
}
