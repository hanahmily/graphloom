// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { coverageBlock } from "./acceptance.js";
import type { AcceptanceItem, CoverageEntry, DecisionRecord } from "./decision-record.js";
import { MAX_DISCOVERY_ROUNDS } from "./constants.js";
import { contextPrompt, type ContextDocument } from "./context.js";
import type { Issue } from "./evidence.js";
import { ISSUES_DIR } from "./issues.js";
import { issueRef, type Profile } from "./profile.js";
import { clip, PRIOR_STATUSES, type PriorStatus } from "./review-common.js";
import { ASPECT_TEXT, ASPECTS, isAspect, type Aspect, type RuleGroup } from "./kit/aspects.js";
import { fixedP0Lead, leadLine, LEADS_SCHEMA, MAX_LEADS, type Lead, type LeadKind } from "./kit/leads.js";

export { clip, PRIOR_STATUSES, type PriorStatus } from "./review-common.js";

/** open-code-review warns above this many characters of background; the reviewer gets the same bound. */
const MAX_BACKGROUND_CHARS = 2_000;

const CATEGORIES = ["bug", "security", "performance", "maintainability", "test", "style", "documentation", "other"];
const SEVERITIES = ["critical", "high", "medium", "low"];
const KINDS = ["behavioral", "non-behavioral"];

/**
 * The code reviewer's contract since issue-fix 0.24.0 (design-issue-fix-graph.md, "Review aligned with pr-review"): code-review-v2
 * plus the pass's `aspect`, each comment's `aspect` and `kind` (as pr-review's `pr-code-review-v2` has them) and `leads`, the status
 * of each lead the maintainability reviewer's first pass is given. A result recorded under code-review-v2 still reads, as a pass of
 * every aspect (`all`) with no leads.
 */
export const CODE_REVIEW_CONTRACT = "code-review-v3";

/**
 * What a review pass covers: one aspect, in a discovery round (correctness, maintainability, security, in turn), or `all`, the
 * one pass of a verify-only round (and of a Review the supervisor reentered), which gives every open finding of every aspect its
 * status.
 */
export type PassAspect = Aspect | "all";
export const PASS_ASPECTS: readonly PassAspect[] = [...ASPECTS, "all"];
export const isPassAspect = (v: unknown): v is PassAspect => v === "all" || isAspect(v);

/**
 * What a pass records in its result's `contract` when it was told to report each
 * problem once (issue-fix 0.10.0). The ledger merges duplicates only in passes
 * that carry it: evidence recorded before keeps its finding ids, which verdicts,
 * reviewer references and the issues file name.
 */
export const DEDUPE_CONTRACT = "dedupe-1";

/** The code reviewer's result (code-review-v2), strict enough for Codex's structured output: every property required, none extra. */
export const CODE_REVIEW_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  required: ["aspect", "comments", "prior", "summary", "contract", "leads"],
  properties: {
    contract: { type: "string", enum: [DEDUPE_CONTRACT] },
    aspect: { type: "string", enum: PASS_ASPECTS },
    // The status of each lead the assignment gives (empty when it gives none): raised by a comment (its index), or not an issue.
    leads: LEADS_SCHEMA,
    comments: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "start_line", "end_line", "aspect", "kind", "category", "severity", "content", "finding", "evidence", "distinct"],
        properties: {
          path: { type: "string" },
          start_line: { type: "integer" },
          end_line: { type: "integer" },
          aspect: { type: "string", enum: ASPECTS },
          kind: { type: "string", enum: KINDS },
          category: { type: "string", enum: CATEGORIES },
          severity: { type: "string", enum: SEVERITIES },
          content: { type: "string" },
          finding: { type: "string" },
          evidence: { type: "string" },
          distinct: { type: "boolean" },
        },
      },
    },
    prior: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["finding", "status", "reason"],
        properties: {
          finding: { type: "string" },
          status: { type: "string", enum: PRIOR_STATUSES },
          reason: { type: "string" },
        },
      },
    },
    summary: {
      type: "object",
      additionalProperties: false,
      required: ["total_files", "reviewed_files", "skipped"],
      properties: {
        total_files: { type: "integer" },
        reviewed_files: { type: "integer" },
        skipped: {
          type: "array",
          items: { type: "object", additionalProperties: false, required: ["path", "reason"], properties: { path: { type: "string" }, reason: { type: "string" } } },
        },
      },
    },
  },
});

/**
 * After the per-file review, the change as a whole. The defects a delivered
 * pull request's review still found after the graph's review passed were all
 * across files (#134, #143), which a file-by-file review does not look for.
 */
export const WHOLE_CHANGE_CHECK =
  "Then, with every file's diff read, check the change as a whole, across files: data passed between modules (a value one module produces with a shape, unit, order, size or guarantee another does not expect; a field written but never read, or read on a path where nothing wrote it); promises one file makes that another breaks (a doc comment, type, name, error contract or invariant stated in one place and violated in another, including code the change left as it was); budget and limit invariants (every bound, cap, size limit, timeout, retry count and budget the change adds or relies on, enforced on every path that can exceed it, resume, retry and replay included); and changed paths that no test in the change covers.";

/**
 * One review pass reports a problem once. The cross-file check comes after the
 * per-file review of the same pass, and a sweep pass follows earlier passes of
 * the round: both see what was already raised and must not raise it again
 * (run c44b4ae7-5d1 recorded about 8 problems as 14 findings). The graph also
 * merges, by path and overlapping lines, whatever still comes back twice.
 */
export const DEDUPE_RULE =
  "Report each problem once. The cross-file check adds only problems that none of your per-file comments of this pass and none of the issues listed below (this round's earlier passes included) already describes. When it finds one of those again, either add no comment, or report it with `finding` set to that issue's id (a duplicate of I<n>) and the cross-file evidence. Comments on one file with overlapping lines are merged into one issue by the graph; when two of them are different problems, set `distinct` to true on each. Set the result's `contract` to \"" + DEDUPE_CONTRACT + "\"." ;

/** What the reviewer is told about the change: the issue and the plan, bounded. */
export function reviewBackground(profile: Profile, issue: Issue, record: DecisionRecord): string {
  const head = [
    `Fix for ${issueRef(profile, issue.number)}: ${issue.title}`,
    record.summary.trim(),
    ...(record.test !== undefined ? [`Regression test: ${record.test.name} in ${record.test.package}; expected value from ${record.test.expectedValueSource}.`] : []),
    ...(record.decisions.length > 0 ? ["Decisions:", ...record.decisions.map((d) => `- ${d.point}: ${d.chosen?.trim() || "left unchanged"}`)] : []),
    ...(record.openQuestions.length > 0 ? ["Left unchanged for maintainers:", ...record.openQuestions.map((q) => `- ${q}`)] : []),
    "",
    "Issue:",
  ].join("\n");
  const room = MAX_BACKGROUND_CHARS - head.length - 2;
  const body = issue.body.trim();
  if (room <= 0) return head.slice(0, MAX_BACKGROUND_CHARS);
  if (body.length <= room) return `${head}\n${body}`;
  // Background only: the acceptance items, the planner's reading of the whole issue, are what the change is checked against.
  const note = (left: number) => `\n… (the issue continues for ${left} more characters; the plan's acceptance items are its reading of the whole issue)`;
  const keep = Math.max(0, room - note(body.length).length);
  return `${head}\n${body.slice(0, keep)}${note(body.length - keep)}`;
}

/** How many file names a rule group lists in the assignment; the reviewer's own list has them all. */
const MAX_GROUP_FILES = 40;

/**
 * The code reviewer's assignment: open-code-review's delegation workflow, in
 * which `ocr` selects the files and the agent reviews. `ocr` is the absolute
 * path the environment check found, since the agent's shell may not have it
 * on PATH. A discovery round reviews one aspect per pass (correctness,
 * maintainability, security), with that aspect's rule groups, which the graph
 * resolved from the rule file it wrote (as pr-review does); a verify-only
 * round's pass (`all`) gives every open finding its status.
 */
export function codeReviewInstruction(
  profile: Profile,
  args: {
    ocr: string;
    base: string;
    background: string;
    /** The profile's pinned context documents; the change is reviewed against them too. */
    context?: ContextDocument[];
    known?: KnownFindings;
    sweep?: boolean;
    round?: number;
    /** Whether this is the last discovery round, in which medium findings are tracked (default: round `MAX_DISCOVERY_ROUNDS`). */
    lastRound?: boolean;
    /** Whether the round only verifies the known findings (default: past `MAX_DISCOVERY_ROUNDS`). */
    verifying?: boolean;
    issues?: IssuesFileRef;
    /** What the issue asks for and where the implementer says each item is done; the reviewer verifies it. */
    acceptance?: { items: AcceptanceItem[]; coverage: CoverageEntry[] };
    /** The aspect this pass reviews (default `all`). */
    aspect?: PassAspect;
    /** The aspect's rule file as the graph wrote it, and the groups the graph resolved from its bytes. */
    rules?: { file: string; groups: RuleGroup[] };
    /** The leads the maintainability reviewer's first pass is given, and how many there are in all. */
    leads?: { given: Lead[]; total: number };
    /** The untested functions of the change, which the correctness reviewer gets as context. */
    testGaps?: string[];
  },
): string {
  const ocr = shellQuote(args.ocr);
  const aspect = args.aspect ?? "all";
  const open = args.known?.open ?? [];
  const settled = args.known?.settled ?? [];
  const others = args.known?.others ?? [];
  // After the discovery rounds the pass verifies the known findings only.
  const verifying = args.verifying ?? (args.round !== undefined && args.round > MAX_DISCOVERY_ROUNDS);
  // The last discovery round tracks medium comments too: they are verified and fixed instead of dropped.
  const last = !verifying && (args.lastRound ?? (args.round !== undefined && tracksMedium(args.round)));
  const tracked = last ? "critical, high and medium" : "critical and high";
  const leads = aspect === "maintainability" && !verifying ? (args.leads?.given ?? []) : [];
  const scope = aspect === "all" ? "" : ` for the ${aspect} aspect`;
  const known = [
    ...(open.length > 0
      ? [
          "",
          args.issues !== undefined
            ? `Issues from earlier review passes${aspect === "all" ? "" : ` of the ${aspect} aspect`}, tracked in \`${args.issues.file}\` (readable copy \`${args.issues.markdown}\`). The graph maintains both files and applies your result to them: do not edit them. Give each issue below a status in \`prior\`, by its id, with a reason: \`resolved\` when the current code no longer has the defect (a \`fixed\` issue becomes \`done\`); \`still_present\` when it does, with a reason naming the current file:line of what is still wrong (a \`fixed\` issue is \`reopened\` and the fixer gets your reason); \`withdrawn\` when it was never a defect (an independent verifier judges it again). A \`fixed\` issue carries the fixer's note on what it changed: verify the fix against the code, not the note. Do not report these issues again as comments.`
            : "Open findings from earlier review passes. Give each one a status in `prior`: `resolved` (the current code no longer has the defect), `still_present`, or `withdrawn` (it was never a defect), with a reason. Do not report them again as comments.",
          ...open.map((f) => `- ${f.id} (${f.state}) ${f.description}`),
        ]
      : []),
    ...(others.length > 0
      ? [
          "",
          "Open issues of the other aspects, which their own reviewers give a status. Do not give them a status and do not report them again.",
          ...others.map((f) => `- ${f.id} (${f.state}) ${f.description}`),
        ]
      : []),
    ...(settled.length > 0
      ? [
          "",
          args.issues !== undefined
            ? "Settled issues (done, dismissed or deferred). Do not report them again unless the defect is back in the current code; then report it with its id in `finding`."
            : "Settled findings. Do not report them again unless the defect is back in the current code; then report it with its name in `finding`.",
          ...settled.map((f) => `- ${f.id} (${f.state}) ${f.description}`),
        ]
      : []),
    ...((args.known?.rulings ?? []).length > 0
      ? [
          "",
          "Design rulings that hold in this run: an independent arbiter, or the operator, decided each design point, quoting the issue, its discussion or the pinned documents. Do not raise a ruled point again, by its id or as a new comment, unless the lines the ruling cites have changed in the current code.",
          ...args.known!.rulings!.map((r) => `- ${r}`),
        ]
      : []),
    ...(args.issues !== undefined && !verifying
      ? [
          "",
          `The run tracks ${tracked} findings as issues in \`${args.issues.file}\`: each one you report in \`comments\` becomes an \`open\` issue once an independent verifier confirms it. The graph writes that file from your result; do not edit it.`,
        ]
      : []),
    ...(last
      ? [
          "",
          `This is review round ${args.round ?? MAX_DISCOVERY_ROUNDS}, the last discovery round: after it the review only verifies the findings already raised. In this round medium findings are tracked too: each medium comment is verified like a critical or high one, and a confirmed one must be fixed before the change is delivered. Report a medium issue only when it is a real defect you can show, with the same evidence.`,
        ]
      : !verifying
        ? ["", "Medium comments are kept too: when this review round passes, it is the last discovery round, and its medium comments are verified and must be fixed before the change is delivered. Report a medium issue only when it is a real defect you can show."]
        : []),
    ...(args.sweep === true && !verifying
      ? ["", `An earlier pass${scope} on this same change reported the findings above, and they are being handled. Review every file on your list again and look for ${last ? "critical, high or medium" : "critical or high"} issues${scope} that are not on the list.`]
      : []),
    ...(verifying
      ? [
          "",
          `This is review round ${args.round}, a verification round. The discovery rounds of this run's review were for finding issues, and that search is closed: do not look for new issues and do not raise new findings. Your job is to verify the known findings of every aspect (correctness, maintainability and security) against the current code:`,
          "- give every open finding listed above a status in `prior`, with a reason that names the current file:line you checked;",
          "- check that each fixed finding listed above stays fixed, and report one by name in `finding` only if its defect is back.",
          "Still go through every file on your list, so your coverage summary is complete. If you cannot leave a new critical defect unmentioned, you may report it as a comment with `finding` \"\": it will not block this change and is not verified; the pull request lists it as a follow-up.",
        ]
      : []),
  ];
  const ruleStep =
    args.rules !== undefined && !verifying
      ? [
          `3. The graph wrote this aspect's rule file, \`${args.rules.file}\` (the shipped ${aspect} rules with the project's rules over them), and resolved from its bytes which entry each changed file falls under: the first whose glob matches, \`**\` last. Review each file against its group's rule (do not run \`${ocr} delegate rule\`; these groups are the rules):`,
          ...args.rules.groups.map((g) =>
            g.files.length === 0
              ? `   - \`${g.path}\`: ${g.rule} Files: those of your list its glob matches that no entry above takes.`
              : `   - \`${g.path}\`: ${g.rule} Files: ${g.files.slice(0, MAX_GROUP_FILES).join(", ")}${g.files.length > MAX_GROUP_FILES ? `, and ${g.files.length - MAX_GROUP_FILES} more matching the glob` : ""}.`,
          ),
        ]
      : ["3. Run `" + `${ocr} delegate rule --format json <path>...` + "` with every file on your list. Its output groups the files by the review rules that apply to them."];
  const aspectLine =
    aspect === "all"
      ? []
      : ["", `Aspect: ${aspect}. Review only this: ${ASPECT_TEXT[aspect].focus} Out of scope: ${ASPECT_TEXT[aspect].out} A finding outside the ${aspect} aspect is left out: another reviewer covers it.`];
  const leadLines = leadsBlock(leads, args.leads?.total ?? leads.length);
  const gaps =
    aspect === "correctness" && !verifying && (args.testGaps ?? []).length > 0
      ? ["", "Untested code of the change (context, no status required): an untested edge case can point at wrong behaviour, which is then a behavioral finding.", ...args.testGaps!.slice(0, 40).map((g) => `- ${g}`)]
      : [];
  // The profile's extra rule and the project's rules: in an aspect's rule groups when the graph resolved them, else listed here.
  const extra = args.rules === undefined && !verifying ? [...extraRuleLines(profile), ...projectRuleLines(profile)] : [];
  const readDiff = "(`" + "git diff HEAD -- <path>" + "`; read a new untracked file whole)";
  return [
    `Review the uncommitted change in this worktree against HEAD (the base commit ${args.base})${scope} with open-code-review's delegation mode: open-code-review selects the files; you do the review. Run open-code-review as ${ocr}. Do not change any file, and do not run git commands that write.`,
    ...aspectLine,
    "",
    "1. Run `" + `${ocr} delegate preview --format json` + "`. It lists the reviewable files (workspace mode: tracked changes and new untracked files) and the files it excluded, with reasons.",
    `2. Your list is every changed file. Add back every file preview excluded, whatever its reason: the change's ${profile.review.testFiles}, other tests, docs, fixtures, generated files and anything else it left out. Leave out only \`${ISSUES_DIR}/\`, the run's own bookkeeping, which is not part of the change.`,
    ...ruleStep,
    verifying
      ? `4. For each file, read its diff ${readDiff} and check the known findings below against it, reading any other code you need. Check every file off as reviewed, or as skipped with a concrete reason.`
      : `4. For each file, read its diff ${readDiff} and review it against its rule${scope}, reading any other code you need. Check every file off as reviewed, or as skipped with a concrete reason. Do not stop at the first serious finding.`,
    // Cross-module defects are what a file-by-file review missed (#134, #143); a verification round raises nothing new.
    ...(verifying ? [] : [WHOLE_CHANGE_CHECK, DEDUPE_RULE]),
    verifying
      ? "5. Give every open finding its status in `prior`; a fixed finding whose defect is back is a comment naming it in `finding`, with the path, the line range in the new file, a severity and in `evidence` the concrete failure, with file:line. Check that every file on your list is accounted for."
      : `5. Report each finding once, with the path, the line range in the new file, a category, a severity, and in \`evidence\` the concrete failure: the input or sequence of calls and what goes wrong, with file:line. An independent verifier checks every ${tracked} finding against the code. Drop likely false positives. Check that every file on your list is accounted for.`,
    ...extra,
    ...leadLines,
    ...gaps,
    ...known,
    ...(args.acceptance !== undefined && (aspect === "correctness" || aspect === "all") ? coverageBlock(args.acceptance.items, args.acceptance.coverage) : []),
    "",
    "What the change is for:",
    args.background,
    ...contextPrompt(args.context),
    ...designDocLines(profile),
    "",
    `Your result: \`aspect\` "${aspect}"; \`comments\` with your findings (empty when there are none), each with \`finding\` set to a known finding's name when it reports that finding again and "" otherwise, \`aspect\` ${aspect === "all" ? "the aspect it belongs to (correctness, maintainability or security)" : `"${aspect}"`} and \`kind\` behavioral (wrong runtime behaviour a test can show) or non-behavioral; \`prior\` with a status for every open finding listed above as yours to give (empty when there are none); \`leads\` ${leads.length > 0 ? "with one entry for every lead you were given" : "empty"}; and \`summary\` with \`total_files\` (the files on your list), \`reviewed_files\`, and \`skipped\` (each skipped file with its reason).`,
  ].join("\n");
}

/** The leads block of the maintainability reviewer's first pass (pr-review design §7.3), empty when it is given none. */
function leadsBlock(leads: readonly Lead[], total: number): string[] {
  if (leads.length === 0) return [];
  return [
    "",
    `Leads (${leads.length}${total > leads.length ? ` of ${total}: at most ${MAX_LEADS}, and only as many as the assignment holds, are given; the rest are recorded as not given` : ""}): deterministic pointers the graph computed from the static measurements of the changed functions, the test map and the whole-repository searches. A lead is not a finding: judge each one. For every lead give exactly one entry of \`leads\`: lead (its id), status raised (you raise a comment about it: comment is that comment's index in \`comments\`, counting from 0, and the comment names no earlier finding) or not-an-issue (comment -1, and reason says why, citing path:line), and reason. A raised lead's comment is an ordinary finding, verified like any other. A confirmed finding raised from a reuse, split-function, crap or weak-test lead is critical whatever severity you give it, and must be fixed before the change is delivered (reuse the existing function, split the function, add the missing test); a missing-test lead's finding is at most medium.`,
    ...leads.map(leadLine),
  ];
}

/** "Do not report style": dropped, since the maintainability aspect reviews readability and naming (design, "Review aligned with pr-review"). */
const STYLE_EXCLUSION = /^do not report style\.?$/i;

/** The profile's own review rules (`review.rules`), which are correctness rules, without the style exclusion. */
export function profileRules(profile: Pick<Profile, "review">): string[] {
  return profile.review.rules.filter((r) => !STYLE_EXCLUSION.test(r.trim()));
}

function extraRuleLines(profile: Pick<Profile, "review">): string[] {
  const rules = profileRules(profile);
  return rules.length === 0 ? [] : ["", `Extra rule for ${profile.review.language} files:`, ...rules.map((r) => `- ${r}`)];
}

/**
 * The shared review profile's rules (`projectReview.rules`), which pr-review applies per aspect: each entry applies to the
 * changed files its glob matches. Empty when the profile has none.
 */
export function projectRuleLines(profile: Pick<Profile, "projectReview">): string[] {
  const entries = ASPECTS.flatMap((a) => profile.projectReview.rules[a].map((e) => `- ${a}, files matching \`${e.path}\`: ${e.rule}`));
  if (entries.length === 0) return [];
  return ["", "Project review rules (the project's shared review profile, which its pull request reviews apply too). Review each changed file against every rule whose glob matches it:", ...entries];
}

/** The shared review profile's design document globs (`projectReview.designDocs`), for the reviewer to read from the base. Empty when there are none. */
export function designDocLines(profile: Pick<Profile, "projectReview">): string[] {
  const docs = profile.projectReview.designDocs;
  if (docs.length === 0) return [];
  return ["", `Design and architecture documents the project's review profile names (globs; read the ones that bear on the change from the base with \`git show HEAD:<path>\`, and list them with \`git ls-tree -r --name-only HEAD\`): ${docs.join(", ")}. A finding that the change contradicts one cites the document's lines.`];
}

/** The issues file a pass is pointed at: the JSON the graph maintains and its readable copy. */
export interface IssuesFileRef {
  file: string;
  markdown: string;
}

/** Findings a review pass is shown by name; `description` says where and what. */
export interface KnownFinding {
  id: string;
  state: string;
  description: string;
}

export interface KnownFindings {
  open: KnownFinding[];
  settled: KnownFinding[];
  /** Open findings of the other aspects, which this pass neither gives a status nor raises again. */
  others?: KnownFinding[];
  /** The design rulings that hold, described: a pass must not raise their points again unless their cited lines changed. */
  rulings?: string[];
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./@-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

export interface ReviewComment {
  path: string;
  start_line: number;
  end_line: number;
  category?: string;
  severity?: string;
  content: string;
  /** The known finding this comment reports again. */
  finding?: string;
  /** The concrete failure the reviewer describes. */
  evidence?: string;
  /** The reviewer says this is a different problem from an overlapping comment on the same file: do not merge them. */
  distinct?: boolean;
  /** The aspect the comment declares (code-review-v3). */
  aspect?: Aspect;
  /** Whether the reviewer calls it behavioral (code-review-v3); the verifier's judgment is the one that counts. */
  kind?: "behavioral" | "non-behavioral";
  /** Its index in the result's `comments`, as the reviewer wrote them: a lead status names a comment by it. */
  index?: number;
  /** The lead the reviewer raised it from (set by the ledger from the pass's lead statuses), which sets its severity. */
  lead?: LeadRef;
}

/** A lead a comment was raised from: its id on the candidate, its kind and the measured facts behind it. */
export interface LeadRef {
  id: string;
  kind: LeadKind;
  facts: string[];
}

/**
 * The severity of a comment raised from a lead (pr-review design §7.3, "Severity by lead"): critical for a reuse,
 * split-function, crap or weak-test lead whatever the reviewer proposed, high for an untested-feature lead, at most medium for
 * a missing-test lead.
 */
export function leadSeverity(kind: LeadKind, proposed: string | undefined): string | undefined {
  if (fixedP0Lead(kind)) return "critical";
  if (kind === "untested-feature") return "high";
  return proposed === "critical" || proposed === "high" || proposed === undefined ? "medium" : proposed;
}

export interface PriorFinding {
  finding: string;
  status: PriorStatus;
  reason: string;
}

export interface CodeReviewReport {
  comments: ReviewComment[];
  prior: PriorFinding[];
  totalFiles: number;
  reviewedFiles: number;
  /** The pass was told to report each problem once and says so: the ledger may merge its duplicates. */
  dedupe: boolean;
  skipped: Array<{ path: string; reason: string }>;
  /** The aspect the pass reviewed; `all` for a verify-only pass and for a result recorded under code-review-v2. */
  aspect: PassAspect;
  /** The lead statuses as the reviewer returned them, read against the leads it was given by the ledger. */
  leads: unknown[];
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

const count = (value: unknown): number | undefined => (typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined);

/** The code reviewer's structured result, or why it cannot be read. Comments come most severe first. */
export function parseCodeReview(output: unknown): { report: CodeReviewReport } | { problem: string } {
  const result = object(output);
  if (result === undefined) return { problem: "the code reviewer returned no result" };
  const summary = object(result.summary);
  const totalFiles = count(summary?.total_files);
  const reviewedFiles = count(summary?.reviewed_files);
  if (!Array.isArray(result.comments) || totalFiles === undefined || reviewedFiles === undefined || !Array.isArray(summary?.skipped)) {
    return { problem: "the code reviewer's result has no comments or coverage summary" };
  }
  const comments: ReviewComment[] = [];
  for (const [index, raw] of result.comments.entries()) {
    const c = object(raw);
    if (c === undefined || typeof c.path !== "string" || typeof c.content !== "string") return { problem: "a code review comment has no path or content" };
    comments.push({
      path: c.path,
      start_line: count(c.start_line) ?? 0,
      end_line: count(c.end_line) ?? 0,
      ...(typeof c.category === "string" && c.category !== "" ? { category: c.category } : {}),
      ...(typeof c.severity === "string" && c.severity !== "" ? { severity: c.severity } : {}),
      content: c.content,
      ...(typeof c.finding === "string" && c.finding.trim() !== "" ? { finding: c.finding.trim() } : {}),
      ...(typeof c.evidence === "string" && c.evidence.trim() !== "" ? { evidence: c.evidence } : {}),
      ...(c.distinct === true ? { distinct: true } : {}),
      ...(isAspect(c.aspect) ? { aspect: c.aspect } : {}),
      ...(c.kind === "behavioral" || c.kind === "non-behavioral" ? { kind: c.kind } : {}),
      index,
    });
  }
  const prior: PriorFinding[] = (Array.isArray(result.prior) ? result.prior : []).flatMap((raw) => {
    const p = object(raw);
    const status = PRIOR_STATUSES.find((s) => s === p?.status);
    return p !== undefined && typeof p.finding === "string" && status !== undefined ? [{ finding: p.finding.trim(), status, reason: String(p.reason ?? "") }] : [];
  });
  const skipped = (summary!.skipped as unknown[]).map((raw) => {
    const s = object(raw);
    return { path: String(s?.path ?? ""), reason: String(s?.reason ?? "") };
  });
  const rank = (c: ReviewComment) => { const i = SEVERITIES.indexOf(c.severity ?? ""); return i < 0 ? 1.5 : i; };
  const aspect = isPassAspect(result.aspect) ? result.aspect : "all";
  const leads = Array.isArray(result.leads) ? result.leads : [];
  return { report: { comments: comments.sort((a, b) => rank(a) - rank(b)), prior, totalFiles, reviewedFiles, skipped, dedupe: result.contract === DEDUPE_CONTRACT, aspect, leads } };
}

/** Every file on the reviewer's list was reviewed, and none skipped. */
export function reviewComplete(report: CodeReviewReport): boolean {
  return report.totalFiles > 0 && report.reviewedFiles === report.totalFiles && report.skipped.length === 0;
}

export function describeCoverage(report: CodeReviewReport): string {
  const skipped = report.skipped.slice(0, 5).map((s) => `${s.path} (${s.reason})`);
  return `reviewed ${report.reviewedFiles} of ${report.totalFiles} file(s)${skipped.length > 0 ? `; skipped ${skipped.join(", ")}` : ""}`;
}

/** A comment without a severity counts as blocking: the change must not pass on a missing label. */
export function isBlocking(c: Pick<ReviewComment, "severity">): boolean {
  return c.severity === undefined || c.severity === "critical" || c.severity === "high";
}

/**
 * The last discovery round tracks medium comments as findings too (verified, blocking once confirmed), instead of dropping them.
 * It is round `MAX_DISCOVERY_ROUNDS`, or an earlier round that passed (`last`, the ledger's `lastDiscovery`).
 */
export const tracksMedium = (round: number, last: number = MAX_DISCOVERY_ROUNDS): boolean => round === last;

/** A comment of `round` that becomes a finding: a blocking one, or a medium one in the last discovery round. */
export function isTracked(c: Pick<ReviewComment, "severity">, round: number, last: number = MAX_DISCOVERY_ROUNDS): boolean {
  return isBlocking(c) || (c.severity === "medium" && tracksMedium(round, last));
}

export function blockingComments(report: CodeReviewReport): ReviewComment[] {
  return report.comments.filter(isBlocking);
}

export function describeComment(c: ReviewComment): string {
  const where = c.start_line > 0 ? `${c.path}:${c.start_line}${c.end_line > c.start_line ? `-${c.end_line}` : ""}` : c.path;
  const lead = c.lead !== undefined ? ` Raised from lead ${c.lead.id} [${c.lead.kind}]: ${clip(c.lead.facts.join("; "), 600)}.` : "";
  return `${where} (${[c.severity || "no severity", c.aspect, c.category].filter(Boolean).join(", ")}): ${clip(c.content, 1_200)}${lead}`;
}