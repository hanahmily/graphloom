// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Two-step acceptance of a delivery (docs/design-issue-fix-graph.md, "Delivery acceptance"). After the deliver command put
 * the change on `fix/<issue>`, the run does not end until
 *
 *  1. a deterministic check (no model) finds the delivery whole: the branch holds a commit over the integrated base whose
 *     tree differs from it, with the files the change touches, no `.graphloom/` file and the closing line of the commit
 *     message, and the pull request body artifact is not empty and carries the closing reference the profile implies and
 *     the release note the record gives (`pullRequest.releaseNote`); and
 *  2. unless the profile turns it off (`delivery.acceptanceCheck`), an independent read-only agent judged every criterion
 *     and required scope item the issue states against the delivered diff, and none is not met.
 *
 * A failure of either sends Fix back with the reason (a reentry within the review reentry cap and the corrections budget).
 * This module holds the pure parts: the profile option, the check's command and its reading, the agent's contract,
 * assignment and verdicts, and the feedback Fix gets.
 */

import type { EnvironmentCommand } from "@graphloom/sdk";
import type { CommandRun } from "./evidence.js";
import { succeeded } from "./evidence.js";
import { issueRef, type Profile } from "./profile.js";
import { ISSUES_DIR } from "./issues.js";
import { BODY_QUOTE, checkLine, type ExclusionSource, type ObservedCheck } from "./acceptance-evidence.js";
import type { Quote } from "./review-common.js";
import { diffLines, READ_ONLY_TOOLS, type ChangeDiff } from "./change-diff.js";
import { REPO_FULL_NAME } from "./publish.js";
import { givenBody } from "./prompts.js";
import { NO_NOTE, readSection, sameNote, type ReleaseNote } from "./release-note.js";

/** The check's command id, in the evidence. */
export const DELIVERY_CHECK = "delivery-check";
/** The acceptance reader's result contract. */
export const ACCEPTANCE_CONTRACT = "issue-acceptance-v1";
/** The prefix of the acceptance job's tag; the delivered commit follows it. */
const ACCEPTANCE_TAG = "acceptance:";
/** Acceptance reader runs for one delivered commit that did not return a usable judgement, before the supervisor decides. */
export const MAX_ACCEPTANCE_ATTEMPTS = 2;
/** Most changed paths the check names; the commit must hold each. */
const MAX_PATH_ARG_CHARS = 4_000;
/** The executor allows 64 arguments; the script, its name and three fixed arguments take seven. */
const MAX_PATH_ARGS = 57;
/** The tag of the implementer job that rewrites only the pull request body's record (a body-only correction). */
export const BODY_CORRECTION_TAG = "body-correction";
/** Body-only corrections one run may spend, apart from the review reentry cap and the corrections budget. */
export const MAX_BODY_CORRECTIONS = 2;
/** Most unmet items one correction carries. */
const MAX_FEEDBACK_ITEMS = 20;

/** `delivery` of the profile: what the run verifies before it ends, and whether it publishes. */
export interface DeliveryOptions {
  /** Whether an independent agent judges the delivered change against the issue's own words (default true). */
  acceptanceCheck: boolean;
  /** Whether the run pushes the delivered branch and opens the pull request itself (default false: the delivery stays local). */
  openPullRequest: boolean;
  /** The repository the branch is pushed to (a fork), `owner/name`; the project repository when absent. */
  headRepository?: string;
}

const DELIVERY_KEYS = ["acceptanceCheck", "openPullRequest", "headRepository"];

/** The profile's `delivery` section, checked; absent means the defaults. */
export function deliveryOptions(profile: Profile): { options: DeliveryOptions } | { problem: string } {
  const raw = (profile as unknown as { delivery?: unknown }).delivery;
  if (raw === undefined) return { options: { acceptanceCheck: true, openPullRequest: false } };
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { problem: 'delivery must be an object, such as { "acceptanceCheck": false }' };
  const entries = raw as Record<string, unknown>;
  for (const key of Object.keys(entries)) if (!DELIVERY_KEYS.includes(key)) return { problem: `delivery.${key} is not a delivery setting; they are ${DELIVERY_KEYS.join(", ")}` };
  if (entries["acceptanceCheck"] !== undefined && typeof entries["acceptanceCheck"] !== "boolean") return { problem: "delivery.acceptanceCheck must be true or false" };
  if (entries["openPullRequest"] !== undefined && typeof entries["openPullRequest"] !== "boolean") return { problem: "delivery.openPullRequest must be true or false" };
  const head = entries["headRepository"];
  if (head !== undefined && (typeof head !== "string" || !REPO_FULL_NAME.test(head))) return { problem: 'delivery.headRepository must be a repository, "owner/name"' };
  const openPullRequest = entries["openPullRequest"] === true;
  if (openPullRequest && !REPO_FULL_NAME.test(profile.project)) return { problem: `delivery.openPullRequest opens the pull request on the profile's project, which must be "owner/name"; it is ${JSON.stringify(profile.project)}` };
  return { options: { acceptanceCheck: entries["acceptanceCheck"] !== false, openPullRequest, ...(typeof head === "string" ? { headRepository: head } : {}) } };
}

/**
 * The check, in the run's worktree (its HEAD is the integrated base, the change uncommitted there): every problem is
 * printed on stderr, one per line, and the exit code is 1 when there is any.
 * Arguments: branch, delivered commit, the commit message's closing line ("" for none), then the paths the change touches, newline-joined into arguments of at most MAX_PATH_ARG_CHARS (the command executor bounds an argument count and size).
 */
const CHECK_SCRIPT = [
  "set -u",
  'branch="$1"; commit="$2"; trailer="$3"; shift 3',
  'problems=""',
  'add() { problems="$problems$1\n"; }',
  'short() { printf "%.12s" "$1"; }',
  'tip="$(git rev-parse --verify --quiet "refs/heads/$branch" 2>/dev/null || true)"',
  'base="$(git rev-parse HEAD)"',
  'if [ -z "$tip" ]; then add "the branch $branch does not exist"; else',
  '  if [ "$tip" != "$commit" ]; then add "the branch $branch is at $(short "$tip"), not at the delivered commit $(short "$commit")"; fi',
  '  count="$(git rev-list --count "$base..$tip" 2>/dev/null || echo 0)"',
  '  if [ "$count" -lt 1 ]; then add "the branch $branch holds no commit over the integrated base $(short "$base")"; fi',
  '  if ! git merge-base --is-ancestor "$base" "$tip" 2>/dev/null; then add "the branch $branch is not built on the integrated base $(short "$base")"; fi',
  '  if [ "$(git rev-parse "$tip^{tree}")" = "$(git rev-parse "$base^{tree}")" ]; then add "the delivered commit\'s tree is the integrated base\'s: the change is empty"; fi',
  '  files="$(git -c core.quotepath=off diff --no-renames --name-only "$base" "$tip")"',
  `  private="$(printf '%s\\n' "$files" | grep -E '(^|/)${ISSUES_DIR.replace(".", "\\.")}(/|$)' | head -5 | tr '\\n' ' ' || true)"`,
  '  if [ -n "$private" ]; then add "the delivered commit contains ' + ISSUES_DIR + ' files, which belong to the run: $private"; fi',
  '  for chunk in "$@"; do',
  '    while IFS= read -r p; do',
  '      [ -n "$p" ] || continue',
  `      printf '%s\\n' "$files" | grep -Fxq -- "$p" || add "the delivered commit does not contain $p, which the change touches"`,
  '    done <<EOF_PATHS',
  '$chunk',
  'EOF_PATHS',
  '  done',
  '  if [ -n "$trailer" ]; then git log -1 --format=%B "$tip" | grep -Fxq -- "$trailer" || add "the commit message lacks its closing line: $trailer"; fi',
  "fi",
  'if [ -n "$problems" ]; then printf "%s" "$problems" >&2; exit 1; fi',
  'echo "ok $tip"',
].join("\n");

/**
 * The check's command for the delivered `commit` on `branch`. `trailer` is the commit message's closing line (`Fixes
 * owner/repo#N`, `Implements ...`), `paths` the files the change touches, each of which the commit must hold.
 */
export function deliveryCheckCommands(args: { branch: string; commit: string; trailer: string; paths: readonly string[] }): EnvironmentCommand[] {
  const paths = [...new Set(args.paths.filter((p) => p !== "" && !p.includes("\n") && p.length <= MAX_PATH_ARG_CHARS && p !== ISSUES_DIR && !p.startsWith(`${ISSUES_DIR}/`)))];
  // Paths travel newline-joined, packed greedily into arguments the executor accepts; none is dropped.
  const chunks: string[] = [];
  for (const p of paths) {
    const last = chunks.at(-1);
    if (last !== undefined && last.length + 1 + p.length <= MAX_PATH_ARG_CHARS) chunks[chunks.length - 1] = `${last}\n${p}`;
    else chunks.push(p);
  }
  return [{ id: DELIVERY_CHECK, argv: ["sh", "-c", CHECK_SCRIPT, DELIVERY_CHECK, args.branch, args.commit, args.trailer, ...chunks.slice(0, MAX_PATH_ARGS)], timeoutMs: 60_000 }];
}

/** The commit a deliver command's stdout names (its last line), when it looks like one. */
export function deliveredCommit(run: CommandRun): string | undefined {
  const last = run.command.stdoutTail.trim().split("\n").at(-1)?.trim() ?? "";
  return /^[0-9a-zA-Z]{6,64}$/.test(last) ? last : undefined;
}

/** The commit message's last line, which carries the closing reference or the implements line; "" when there is none. */
export function closingLine(message: string): string {
  return message.split("\n").map((l) => l.trimEnd()).filter((l) => l !== "").at(-1) ?? "";
}

/** The line the body must carry for the profile: each footer line with the issue reference, or the reference; under `reference`, its implements line. */
export function expectedClosing(profile: Profile, issue: number): string[] {
  const ref = issueRef(profile, issue);
  const { reference, footer } = profile.pullRequest;
  if (reference !== undefined) return [`Implements ${reference.subject}`];
  const closing = footer.filter((l) => l.includes("{issue}")).map((l) => l.replaceAll("{issue}", ref));
  return closing.length > 0 ? closing : [ref];
}

/** The body a deliver command wrote, whole: its report, or the text it was given when the report keeps only the end. */
export function writtenBody(deliver: CommandRun): string {
  const report = deliver.command.report;
  return report?.truncated === true ? givenBody(deliver.command.argv ?? []) : (report?.text ?? "");
}

/** What the pull request body artifact (the deliver command's report) lacks, as reasons; empty when it is whole. `note`: the release note the body was written with (prompts.ts `releaseNoteOf`). */
export function bodyProblems(profile: Profile, issue: number, deliver: CommandRun, note?: ReleaseNote): string[] {
  const text = deliver.command.report?.text ?? "";
  if (text.trim() === "") return ["the pull request body artifact (the deliver command's report) is missing or empty"];
  // The release note stands near the top, so it is looked for in the whole body.
  const heading = profile.pullRequest.releaseNote?.heading;
  const lost =
    heading !== undefined && note !== undefined && "lines" in note && !sameNote(readSection(writtenBody(deliver), heading), note.lines)
      ? [`the pull request body does not carry its "${heading}" section as the decision record gives it: ${noteText(note.lines)}`]
      : [];
  // The report holds only the body's tail; the deliver command wrote the whole body, so a cut one is not searched.
  if (deliver.command.report?.truncated === true) return lost;
  return [
    ...expectedClosing(profile, issue)
      .filter((line) => !text.includes(line))
      .map((line) => `the pull request body does not carry its closing reference: ${line}`),
    ...lost,
  ];
}

const noteText = (lines: readonly string[]): string => (lines.length === 0 ? NO_NOTE : lines.join(" / "));
/** Most characters of a release note in the run's result line, which the run hub shows to 500 characters. */
const MAX_NOTE_IN_RESULT = 160;
const clipNote = (text: string): string => (text.length > MAX_NOTE_IN_RESULT ? `${text.slice(0, MAX_NOTE_IN_RESULT)}…` : text);

/**
 * What the run's result says about the release note: the note, or that the body has no section and why. `body` is the
 * delivered body; `opened` the body the pull request was opened with, when the run delivered again after opening it. What
 * the operator has to do comes first.
 */
export function releaseNoteResult(heading: string, note: ReleaseNote, body: string, opened?: string): string {
  const read = readSection(body, heading);
  const said =
    "lines" in note
      ? `release note: ${clipNote(noteText(note.lines))}`
      : `the pull request body has no "${heading}" section, so release tooling may use the pull request's title instead: ${note.problem}` +
        (read !== undefined ? `; its other text holds a "${heading}" heading of its own, which release tooling may read: ${clipNote(noteText(read))}` : "");
  if (opened === undefined) return said;
  const before = readSection(opened, heading);
  if (before === undefined ? read === undefined : read !== undefined && sameNote(before, read)) return said;
  return `update the open pull request's description, whose "${heading}" section is ${before === undefined ? "missing" : `an earlier one (${clipNote(noteText(before))})`}; ${said}`;
}

/** Why the deliver command's check failed: its reasons, one per line; undefined when it passed. */
export function checkProblems(check: CommandRun): string[] | undefined {
  if (succeeded(check.command)) return undefined;
  const lines = [check.command.stderrTail, check.command.spawnError ?? ""].join("\n").split("\n").map((l) => l.trim()).filter((l) => l !== "");
  if (check.command.timedOut === true) return ["the delivery check timed out"];
  return lines.length > 0 ? lines.slice(0, 10) : [`the delivery check exited ${check.command.exitCode ?? "on a signal"}`];
}

/** The acceptance job's tag for a delivered commit. */
export const acceptanceTag = (commit: string): string => `${ACCEPTANCE_TAG}${commit}`;
/** The commit an acceptance job's tag names. */
export function taggedCommit(tag: string | undefined): string | undefined {
  return tag?.startsWith(ACCEPTANCE_TAG) === true ? tag.slice(ACCEPTANCE_TAG.length) : undefined;
}

/**
 * `unverified`: nothing the run did proves the item (a benchmark or an end-to-end test that did not run); reported, never
 * counted as met. `inconclusive`: the evidence the item needs could not be read, so the reader judged nothing; the read
 * is not usable.
 */
export const ACCEPTANCE_VERDICTS = ["met", "not-met", "out-of-scope", "unverified", "inconclusive"] as const;
export type AcceptanceVerdict = (typeof ACCEPTANCE_VERDICTS)[number];

/** What a not-met item is about: the delivered change, or only the words of the pull request body (the default is the change). */
export const ACCEPTANCE_ABOUT = ["change", "body"] as const;
export type AcceptanceAbout = (typeof ACCEPTANCE_ABOUT)[number];

const strict = (properties: Record<string, unknown>) => ({ type: "object", additionalProperties: false, required: Object.keys(properties), properties });

export const ACCEPTANCE_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  required: ["items"],
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        // The fields after `evidence` are since 0.48.0; a run keeps the contract it pinned at intake, and its items are read without them.
        required: ["requirement", "verdict", "evidence", "behavioral", "quotes", "tests", "source", "sourceQuote"],
        properties: {
          requirement: { type: "string" },
          verdict: { type: "string", enum: [...ACCEPTANCE_VERDICTS] },
          evidence: { type: "string" },
          behavioral: { type: "boolean" },
          quotes: { type: "array", items: strict({ path: { type: "string" }, line: { type: "integer" }, text: { type: "string" } }) },
          tests: { type: "array", items: strict({ check: { type: "string" }, file: { type: "string" }, name: { type: "string" } }) },
          source: { type: "string" },
          sourceQuote: { type: "string" },
          about: { type: "string", enum: [...ACCEPTANCE_ABOUT] },
        },
      },
    },
  },
});

export interface AcceptanceItem {
  requirement: string;
  verdict: AcceptanceVerdict;
  evidence: string;
  /** The requirement is about what the software does when it runs, which a check shows and the source alone does not. */
  behavioral?: boolean;
  /** Lines of the delivered change (or of its diff, or of the pull request body); absent in a read under the contract before 0.48.0. */
  quotes?: Quote[];
  /** The controller's checks the reader says show the item, each with the test in it. */
  tests?: Array<{ check: string; file: string; name: string }>;
  /** For `out-of-scope`: the text that excludes the item, and its words. */
  source?: string;
  sourceQuote?: string;
  /** What a met item rests on, as the graph found it (acceptance-evidence.ts): a check the controller ran, or the source alone. */
  proof?: "executed" | "source";
  /** What of its evidence does not hold, as the graph found it; the read is not usable then. */
  problem?: string;
  /** `body` when only the pull request body's words fall short, curable by rewording it with no file touched; otherwise `change`. */
  about: AcceptanceAbout;
}

/** The reader's judgement, or why it is unusable (no item, an unknown verdict, a verdict without its evidence). */
export function parseAcceptance(output: unknown): { items: AcceptanceItem[] } | { problem: string } {
  const items = output !== null && typeof output === "object" ? (output as { items?: unknown }).items : undefined;
  if (!Array.isArray(items) || items.length === 0) return { problem: "the acceptance reader judged no item of the issue" };
  const parsed: AcceptanceItem[] = [];
  for (const [i, raw] of items.entries()) {
    const item = raw as Record<string, unknown> | null;
    const requirement = typeof item?.["requirement"] === "string" ? item["requirement"].trim() : "";
    const evidence = typeof item?.["evidence"] === "string" ? item["evidence"].trim() : "";
    const verdict = item?.["verdict"];
    if (requirement === "" || !ACCEPTANCE_VERDICTS.includes(verdict as AcceptanceVerdict)) return { problem: `acceptance item ${i + 1} has no requirement or no valid verdict` };
    if (evidence === "") return { problem: `acceptance item ${i + 1} (${requirement.slice(0, 80)}) gives no evidence for its verdict` };
    const about = item?.["about"] === "body" ? "body" : "change";
    parsed.push({ requirement, verdict: verdict as AcceptanceVerdict, evidence, about, ...evidenceFields(item!) });
  }
  return { items: parsed };
}

/** The fields that carry an item's evidence; none for a read under the contract before 0.48.0. */
function evidenceFields(item: Record<string, unknown>): Partial<AcceptanceItem> {
  if (!Array.isArray(item["quotes"])) return {};
  const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
  const objects = (v: unknown) => (Array.isArray(v) ? v : []).filter((o): o is Record<string, unknown> => o !== null && typeof o === "object");
  return {
    behavioral: item["behavioral"] === true,
    quotes: objects(item["quotes"]).map((q) => ({ path: text(q["path"]), line: Number(q["line"]), text: text(q["text"]) })),
    tests: objects(item["tests"]).map((t) => ({ check: text(t["check"]), file: text(t["file"]), name: text(t["name"]) })),
    source: text(item["source"]),
    sourceQuote: text(item["sourceQuote"]),
  };
}

/** The items the delivered change does not meet. */
export const unmet = (items: readonly AcceptanceItem[]): AcceptanceItem[] => items.filter((i) => i.verdict === "not-met");

/** The items the reader could not judge: the evidence they need was not readable. */
export const inconclusive = (items: readonly AcceptanceItem[]): AcceptanceItem[] => items.filter((i) => i.verdict === "inconclusive");

/**
 * Whether the delivered change itself is whole and only the body's words fall short: every not-met item is about the body.
 * Such a miss goes back as a body-only correction, which spends no reentry and no correction.
 */
export const onlyBodyMisses = (missing: readonly AcceptanceItem[]): boolean => missing.length > 0 && missing.every((i) => i.about === "body");

/** The assignment of a body-only correction: rewrite the record the body is built from, change no file. */
export function bodyCorrectionFeedback(items: readonly AcceptanceItem[], noteHeading?: string): string[] {
  const shown = items.slice(0, MAX_FEEDBACK_ITEMS);
  return [
    "The run delivered your change, and an independent reader found the pull request body short of what the issue or the operator's answers require. The change itself is accepted: do not change any file, run nothing, and do not widen the change.",
    "The body is built from your decision record: its Summary is `change`, then your decisions (point, chosen, basis), your open questions and your follow-ups. Return the decision-record-v2 result again with those fields worded so the body states each item below; keep everything else in the record as it is.",
    ...(noteHeading !== undefined ? [`The body's "${noteHeading}" section is your record's \`releaseNote\`: give it again too, unchanged unless an item below is about it.`] : []),
    ...shown.map((i) => `- ${i.requirement}\n  Missing from the body: ${i.evidence}`),
    ...(items.length > shown.length ? [`- ${items.length - shown.length} more item(s); the first ${shown.length} are listed.`] : []),
  ];
}

/** The correction Fix gets for a failed check: the reasons, and what to do. */
export function checkFeedback(problems: readonly string[]): string[] {
  return [
    "The run delivered your change to its local branch and checked the delivery before ending; the check failed. Fix what it reports, keeping everything that already passes. The run delivers again once Fix and Review accept the change:",
    ...problems.map((p) => `- ${p}`),
  ];
}

/** The correction Fix gets for items of the issue the delivered change does not meet. */
export function acceptanceFeedback(items: readonly AcceptanceItem[]): string[] {
  const shown = items.slice(0, MAX_FEEDBACK_ITEMS);
  return [
    "The run delivered your change, and an independent reader of the issue's own words found these required items not met. Meet each one (the reader's evidence follows it), keeping everything that already passes. Do not widen the change beyond what the issue states:",
    ...shown.map((i) => `- ${i.requirement}\n  Not met: ${i.evidence}`),
    ...(items.length > shown.length ? [`- ${items.length - shown.length} more item(s) not met; the first ${shown.length} are listed.`] : []),
  ];
}

/** The acceptance reader's assignment: the issue as fetched, and where the delivered change is. */
export function acceptanceInstruction(args: {
  ref: string;
  /** The run's context (run-context.ts `contextPart`): the issue, the answers, the documents and the rulings. */
  context: readonly string[];
  branch: string;
  commit: string;
  base: string;
  /** The delivered commit against the base, as a file. */
  diff: ChangeDiff;
  /** Whether the context holds operator's answers, standing instructions for the delivery. */
  answered?: boolean;
  /** The pull request body the run wrote (the deliver command's report; whole). */
  body?: { text: string };
  /** What the controller's checks observed on the delivered change (validators.ts `observedChecks`). */
  checks: readonly ObservedCheck[];
  /** The texts an exclusion may quote, by name. */
  exclusions: readonly ExclusionSource[];
  /** What did not hold in the last read's evidence. */
  problems?: readonly string[];
}): string {
  const answered = args.answered === true;
  return [
    `You are an independent acceptance reader for ${args.ref}. You did not write the change, and you change nothing. ${READ_ONLY_TOOLS}`,
    answered || args.body !== undefined
      ? "Judge the delivered change and its pull request body against the issue's own words and the operator's answers. This is a scope check against what the issue and the answers ask for, not a code review: a separate review judged correctness, style and design, so do not raise those."
      : "Judge the delivered change against the issue's own words. This is a scope check against what the issue asks for, not a code review: a separate review judged correctness, style and design, so do not raise those.",
    "",
    ...args.context,
    "",
    ...(args.body !== undefined
      ? [
          "The pull request body the run wrote for this commit. It describes the change in the implementer's words: what it claims is not evidence that the change does it:",
          "```",
          args.body.text.replace(/\n$/, ""),
          "```",
          "",
        ]
      : []),
    `The delivered change is the commit ${args.commit} on the local branch ${args.branch} of this repository, on the integrated base ${args.base}. The worktree holds the same files as that commit: read a file there as delivered.`,
    ...diffLines(args.diff, "the item's verdict is `inconclusive`"),
    "",
    "What the controller's own checks observed on the delivered change, each by its id:",
    ...args.checks.map((c) => `- ${c.id}: ${checkLine(c)}`),
    "",
    ...((args.problems ?? []).length > 0 ? ["The last read's evidence did not hold. Judge again and quote exactly:", ...args.problems!.slice(0, MAX_FEEDBACK_ITEMS).map((p) => `- ${p}`), ""] : []),
    "Your result is `items`: one entry for each acceptance criterion, checkbox, expected result and required scope item the issue and its comments state, each with:",
    "- `requirement`: the item as the issue words it, quoted;",
    "- `verdict`: met when the delivered change does it; not-met when the change does not, or does it only in part; out-of-scope only when the issue, a comment, the operator or a design ruling places the item outside this change; unverified when nothing proves it, for example a benchmark or an end-to-end test the issue asks for that no check above ran; inconclusive only when the evidence the item needs could not be read;",
    "- `evidence`: for met, the file and line of the change that does it, or the test that shows it; for not-met, what is missing and the file and line where it should be; for out-of-scope, why the quoted sentence excludes it; for unverified, what proof is missing; for inconclusive, what could not be read;",
    "- `behavioral`: true when the item is about what the software does when it runs; false for documentation, a file, a name or another thing the source itself shows;",
    `- \`quotes\`: the lines that show it, each \`{path, line, text}\`, text copied from that one line of the file as delivered (at least 8 characters, or the whole line). For a removed line, or a file whose name has no extension, quote the line of ${args.diff.path} with its line number there; for the pull request body, use the path "${BODY_QUOTE}" and line 1. Empty when there is none;`,
    "- `tests`: for a met item, the checks above that show it, each `{check, file, name}`: the check's id, and the test that shows the item with its file and its name as written there (empty strings for a check that is not made of tests). A met behavioral item needs one that passed; without it the item is reported as unverified. Empty when there is none;",
    `- \`source\`, \`sourceQuote\`: for out-of-scope, the text that excludes the item (${args.exclusions.map((s) => s.source).join(", ")}) and its words, copied exactly (at least 8 characters, or the whole line); else empty strings.`,
    ...(answered || args.body !== undefined
      ? [
          "- `about` (optional, only for a not-met item): `body` when the change is right and only the pull request body's words fall short, so rewording the body alone would meet the item (for example an answer that asks the body to state something); omit it, or `change`, when a file must change.",
          "An operator's answer that asks for something in the pull request body, or in the change, is an item like any other: quote the part of the answer as the requirement.",
        ]
      : []),
    "Do not invent requirements the issue does not state, and do not count a nice-to-have the issue merely mentions. Judge every item; when the issue states none, judge the one thing it asks for.",
  ].join("\n");
}
