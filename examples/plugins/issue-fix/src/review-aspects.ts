// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The Review stage's groundwork, leads and rule files (docs/design-issue-fix-graph.md, "Review aligned with pr-review"): the same
 * code pr-review runs, from the vendored review kit, over issue-fix's candidate, the uncommitted change in the run worktree.
 *
 * 1. `change-files`, one read-only command in the worktree, lists the changed paths (tracked and untracked, `.graphloom/`
 *    left out) and the changed lines' hunk headers (`git diff -U0 -w` against HEAD, the base commit), with the base commit.
 * 2. The changed files are observed, so symbols and measurements come from the candidate's bytes.
 * 3. The kit's groundwork (`groundworkState`, without the dependency inventory or the base export) reads the base's
 *    declarations and runs the whole-repository searches for the new symbols (up to `limits.maxNewSymbols`), and the kit's
 *    measurements (`measurementState`, static only: no coverage, so `crap` uses its unknown-coverage rule) run gometrics and
 *    tsmetrics confined with no network, over the changed functions and, for a modified one, its base.
 * 4. `computeLeads` gives the leads (no `untested-feature`: issue-fix has no change report; no `weak-test`: no mutation).
 *
 * Every step is a pure function of the evidence, so the ledger and the code review validator recompute the leads a pass was
 * given. The rule files are the shipped aspect rules with the shared review profile's rules over them, and the profile's own
 * `review.rules` (what the change breaks) as correctness rules for its language's files; plugin code resolves which entry each
 * changed file falls under from the written bytes, as pr-review does.
 */
import type { EnvironmentCommand, EvidenceRecord } from "@graphloom/sdk";
import { ASPECTS, RULE_GLOBS, effectiveRules, ruleGroups, type Aspect, type RuleEntry, type RuleGroup } from "./kit/aspects.js";
import { commandRuns, latestFile, reportText, succeeded, type CommandRun } from "./kit/evidence.js";
import { groundworkState, type Groundwork } from "./kit/groundwork.js";
import { computeLeads, correctnessContext, leadLine, type Lead } from "./kit/leads.js";
import { DIFF_HEADERS_AWK, measurementState, observable, type Batch, type BaseBatch } from "./kit/measurements.js";
import { unquoteGitPath } from "./kit/metrics/hunks.js";
import type { Hunks, MetricsRecord } from "./kit/metrics/record.js";
import type { ParsedPatch, PatchLine } from "./kit/patch.js";
import { DEFAULT_LIMITS, DEFAULT_MAX_PARENT_TOKENS, DEFAULT_REPRO, type MetricsConfig, type ReviewConfig, type SymbolPack } from "./kit/profile.js";
import type { PullFile } from "./kit/snapshot.js";
import { writeTextFileCommand, writtenText } from "./issues.js";
import { profileRules } from "./ocr.js";
import type { Profile } from "./profile.js";

/** The command that lists the change: its paths, its hunk headers and the base commit. */
export const CHANGE_FILES = "change-files";
/** Where the graph writes the aspects' effective rule files; `.graphloom/` is ignored by Git and left out of the change. */
export const RULES_DIR = ".graphloom/review/rules";
export const rulesFile = (aspect: Aspect): string => `${RULES_DIR}/${aspect}.json`;
export const rulesCommandId = (aspect: Aspect): string => `review-rules-${aspect}`;
/** Bytes of hunk headers one report holds; a change past it is reviewed without leads. */
const MAX_CHANGE_REPORT_BYTES = 60_000;
/** The similarity a body must reach to be a `reuse` candidate (pr-review's `questions.similarity` default). */
export const REUSE_SIMILARITY = 0.5;

/** The settings the kit's groundwork and measurements read: pr-review's defaults, static measurements only. */
const METRICS: MetricsConfig = { generated: [], coverage: false, mutation: { enabled: false }, files: {}, staticOnly: true };
const KIT_REVIEW: ReviewConfig = { fork: { maxParentTokens: DEFAULT_MAX_PARENT_TOKENS }, rules: { correctness: [], maintainability: [], security: [] }, repro: { ...DEFAULT_REPRO, enabled: false } };
const KIT_PROFILE = {
  symbols: [] as SymbolPack[],
  metrics: METRICS,
  questions: { excludeRoots: [] as string[], similarity: REUSE_SIMILARITY, maxCandidates: 5, designDocs: [] as string[], incremental: true },
  limits: DEFAULT_LIMITS,
  review: KIT_REVIEW,
};

const SCRIPT =
  'set -eu; g="git -c core.hooksPath=/dev/null -c core.quotePath=true"; out="$GRAPHLOOM_REPORT_FILE"; ' +
  '{ printf "# base %s\\n" "$($g rev-parse HEAD)"; echo "# status"; $g diff --name-status --no-renames HEAD -- . ":(exclude).graphloom"; ' +
  'echo "# untracked"; $g ls-files --others --exclude-standard -- . ":(exclude).graphloom"; echo "# hunks"; } > "$out"; ' +
  `rc=$( { { $g diff -U0 -w --no-color --no-ext-diff --no-textconv --no-renames HEAD -- . ":(exclude).graphloom" && s=0 || s=$?; echo "$s" >&3; } | awk '${DIFF_HEADERS_AWK}' >> "$out"; } 3>&1 ); ` +
  '[ "$rc" = 0 ] || { echo "git diff exited $rc" >&2; exit 1; }; ' +
  // The size in bytes of each changed file there is, so its text is read in whole chunks.
  'echo "# sizes" >> "$out"; { $g diff --name-only --no-renames -z HEAD -- . ":(exclude).graphloom"; $g ls-files -z --others --exclude-standard -- . ":(exclude).graphloom"; } | ' +
  '{ xargs -0 -r wc -c -- 2>/dev/null || true; } | grep -v "^ *[0-9]* total$" >> "$out" || true; echo "# end" >> "$out"';

/** The read-only command that lists the change in the worktree: Git hooks and textconv off, nothing written but its report. */
export const changeFilesCommand = (): EnvironmentCommand => ({ id: CHANGE_FILES, argv: ["sh", "-c", SCRIPT, CHANGE_FILES] });

interface HunkHeader {
  baseStart: number;
  baseCount: number;
  headStart: number;
  headCount: number;
}

export interface ChangedPath {
  path: string;
  status: "added" | "modified" | "removed";
  hunks: HunkHeader[];
  /** The file's size in bytes in the worktree, when it has one. */
  size?: number;
}

export interface Change {
  base: string;
  paths: ChangedPath[];
}

/** The change as the report lists it, or why it cannot be read. */
export function parseChange(text: string, truncated: boolean): { change: Change } | { unreadable: string } {
  if (truncated || Buffer.byteLength(text, "utf8") > MAX_CHANGE_REPORT_BYTES) return { unreadable: `the change's hunk headers are over ${MAX_CHANGE_REPORT_BYTES} bytes, more than one command report holds whole` };
  const lines = text.split("\n");
  if (!lines.some((l) => l === "# end")) return { unreadable: "the change listing did not finish" };
  const base = /^# base ([0-9a-f]{40,64})$/.exec(lines[0] ?? "")?.[1];
  if (base === undefined) return { unreadable: "the change listing names no base commit" };
  const byPath = new Map<string, ChangedPath>();
  let section = "";
  let current: ChangedPath | undefined;
  for (const raw of lines.slice(1)) {
    if (raw.startsWith("# ")) {
      section = raw.slice(2);
      current = undefined;
      continue;
    }
    if (raw === "") continue;
    if (section === "status") {
      const tab = raw.indexOf("\t");
      if (tab < 0) continue;
      const code = raw.slice(0, tab);
      const path = unquoteGitPath(raw.slice(tab + 1));
      byPath.set(path, { path, status: code.startsWith("A") ? "added" : code.startsWith("D") ? "removed" : "modified", hunks: [] });
    } else if (section === "untracked") {
      const path = unquoteGitPath(raw);
      byPath.set(path, { path, status: "added", hunks: [] });
    } else if (section === "sizes") {
      const m = /^\s*(\d+) (.+)$/.exec(raw);
      const at = m === null ? undefined : byPath.get(m[2]!);
      if (at !== undefined) at.size = Number(m![1]);
    } else if (section === "hunks") {
      if (raw.startsWith("+++ ")) {
        const name = unquoteGitPath(raw.slice(4).split("\t")[0]!);
        current = name === "/dev/null" ? undefined : byPath.get(name.replace(/^b\//, ""));
        continue;
      }
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw);
      if (m === null || current === undefined) continue;
      current.hunks.push({ baseStart: Number(m[1]), baseCount: m[2] === undefined ? 1 : Number(m[2]), headStart: Number(m[3]), headCount: m[4] === undefined ? 1 : Number(m[4]) });
    }
  }
  return { change: { base, paths: [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) } };
}

/** The latest listing of the change in `evidence` (the candidate's own), read. */
export function recordedChange(evidence: readonly EvidenceRecord[]): { run: CommandRun; read: { change: Change } | { unreadable: string } } | undefined {
  const run = commandRuns(evidence, CHANGE_FILES).at(-1);
  if (run === undefined) return undefined;
  if (!succeeded(run.command)) return { run, read: { unreadable: `the change listing failed (exit ${run.command.exitCode ?? "none"})` } };
  const report = reportText(run);
  return { run, read: parseChange(report.text, report.truncated) };
}

/** Bytes of a changed file one read command reports (base64, 60,000 characters); a larger file is read in as many chunks. */
const TEXT_CHUNK = 45_000;
/** The most chunks the change's files are read in; past it the larger files are left out of the leads, with a note. */
const MAX_TEXT_CHUNKS = 160;
// Base64, so a chunk boundary inside a multibyte character loses nothing: the chunks are joined as bytes, then decoded.
const TEXT_SCRIPT = 'set -eu; tail -c +"$1" -- "$2" | head -c "$3" | base64 | tr -d "\\n" > "$GRAPHLOOM_REPORT_FILE"';
const TEXT_PREFIX = "change-text-";

/** The chunks a change's files are read in: per readable file (in the listing's order) its byte ranges, within the bound. */
function textPlan(change: Change): { reads: Array<{ path: string; size: number; commands: EnvironmentCommand[] }>; skipped: string[] } {
  const reads: Array<{ path: string; size: number; commands: EnvironmentCommand[] }> = [];
  const skipped: string[] = [];
  let used = 0;
  change.paths.forEach((c, i) => {
    if (c.status === "removed" || !observable(c.path) || c.size === undefined) return;
    const n = Math.ceil(c.size / TEXT_CHUNK);
    if (used + n > MAX_TEXT_CHUNKS) {
      skipped.push(c.path);
      return;
    }
    used += n;
    const commands = Array.from({ length: n }, (_, k): EnvironmentCommand => ({ id: `${TEXT_PREFIX}${i + 1}-${k + 1}`, argv: ["sh", "-c", TEXT_SCRIPT, `${TEXT_PREFIX}${i + 1}-${k + 1}`, String(k * TEXT_CHUNK + 1), c.path, String(TEXT_CHUNK)] }));
    reads.push({ path: c.path, size: c.size, commands });
  });
  return { reads, skipped };
}

/**
 * The changed files' bytes, read by read-only commands into their reports rather than observed: an observation would anchor
 * every receipt minted on this candidate (an Arbitrate ruling's among them) to these files, so a later edit of a file the
 * ruling never cited would invalidate it. Each file read whole becomes a file record the kit reads (`latestFile`); one whose
 * chunks do not add up to its size is left out.
 */
function changeTexts(evidence: readonly EvidenceRecord[], change: Change): { missing: EnvironmentCommand[]; records: EvidenceRecord[]; unread: string[] } {
  const plan = textPlan(change);
  const missing: EnvironmentCommand[] = [];
  const records: EvidenceRecord[] = [];
  const unread = [...plan.skipped];
  for (const r of plan.reads) {
    const runs = r.commands.map((c) => commandRuns(evidence, c.id).filter((x) => x.command.argv.length === c.argv.length && x.command.argv.every((a, i) => a === c.argv[i])).at(-1));
    const todo = r.commands.filter((_, i) => runs[i] === undefined);
    if (todo.length > 0) {
      missing.push(...todo);
      continue;
    }
    const chunks = runs.map((x) => (x !== undefined && succeeded(x.command) && !reportText(x).truncated ? Buffer.from(reportText(x).text.trim(), "base64") : undefined));
    const whole = chunks.every((c) => c !== undefined) ? Buffer.concat(chunks as Buffer[]) : undefined;
    if (whole === undefined || whole.length !== r.size) {
      unread.push(r.path);
      continue;
    }
    records.push({ ref: `text:${r.path}`, kind: "file", payload: { path: r.path, bytes: whole.toString("utf8") } } as EvidenceRecord);
  }
  return { missing, records, unread };
}

/**
 * The change's files as the kit reads a pull request's: each with a patch made from the hunk headers and the candidate's
 * observed bytes (an added line's text is the file's line; a removed line's text is not known), and the head-side hunks the
 * static tools measure. A new untracked file is added whole.
 */
export function changeFiles(change: Change, evidence: readonly EvidenceRecord[]): { files: PullFile[]; hunks: Hunks } {
  const files: PullFile[] = [];
  const hunks: Hunks = new Map();
  for (const c of change.paths) {
    const observed = c.status === "removed" ? undefined : latestFile(evidence, c.path);
    const text = observed === undefined || observed.missing ? undefined : observed.bytes;
    const fileLines = text === undefined ? [] : text.split("\n");
    if (text !== undefined && text.endsWith("\n")) fileLines.pop();
    const lines: PatchLine[] = [];
    const ranges: Array<{ start: number; end: number }> = [];
    if (c.status === "added") {
      fileLines.forEach((t, i) => lines.push({ kind: "add", line: i + 1, text: t }));
      if (fileLines.length > 0) ranges.push({ start: 1, end: fileLines.length });
    } else {
      for (const h of c.hunks) {
        for (let k = 0; k < h.baseCount; k += 1) lines.push({ kind: "del", line: h.baseStart + k, text: "" });
        for (let k = 0; k < h.headCount; k += 1) lines.push({ kind: "add", line: h.headStart + k, text: fileLines[h.headStart + k - 1] ?? "" });
        // A removal only: the head line after it, as context, places the removal before it.
        if (h.headCount === 0 && h.baseCount > 0) lines.push({ kind: "ctx", line: h.headStart + 1, baseLine: h.baseStart + h.baseCount, text: fileLines[h.headStart] ?? "" });
        if (h.headCount > 0) ranges.push({ start: h.headStart, end: h.headStart + h.headCount - 1 });
      }
    }
    const parsed: ParsedPatch = { lines, added: lines.filter((l) => l.kind === "add").length, removed: lines.filter((l) => l.kind === "del").length };
    files.push({ path: c.path, status: c.status, previousPath: null, additions: parsed.added, deletions: parsed.removed, patch: null, patchOmitted: false, parsed });
    if (ranges.length > 0) hunks.set(c.path, ranges);
  }
  return { files, hunks };
}

export type LeadsState =
  /** The change is to be listed (with the rule files written in the same job). */
  | { state: "list" }
  | { state: "observe"; paths: string[] }
  /** Read-only commands of the groundwork over the base commit. */
  | { state: "run"; commands: EnvironmentCommand[]; why: string }
  /** The static tools, confined with no network, over the changed functions or the modified functions' base files. */
  | { state: "tools"; batches: Batch[]; hunks: Hunks }
  | { state: "baseFiles"; commands: EnvironmentCommand[] }
  | { state: "baseTools"; batches: BaseBatch[]; base: string }
  | { state: "failed"; problems: string[]; refs: string[] }
  /** The leads, and what the review is told about them; `notes` say why there are none or fewer. */
  | { state: "ready"; leads: Lead[]; records: MetricsRecord[]; changed: string[]; notes: string[]; groundwork?: Groundwork };

/**
 * Where the leads of the candidate stand, from its evidence alone (`evidence` is the candidate's: `forIdentity`). The graph passes
 * `retryable` and the plugin root the tools run from; the ledger and the validator pass neither, and get the same leads once the
 * groundwork is recorded.
 */
export function leadsState(evidence: readonly EvidenceRecord[], opts: { retryable?: (run: CommandRun) => boolean; toolRoot?: string } = {}): LeadsState {
  const listed = recordedChange(evidence);
  if (listed === undefined) return { state: "list" };
  if ("unreadable" in listed.read) return { state: "ready", leads: [], records: [], changed: [], notes: [`no leads: ${listed.read.unreadable}`] };
  const listedChange = listed.read.change;
  const changed = listedChange.paths.map((p) => p.path);
  const texts = changeTexts(evidence, listedChange);
  if (texts.missing.length > 0) return { state: "run", commands: texts.missing, why: `read the ${texts.missing.length} chunk(s) of the changed files the leads are computed from` };
  // A file whose text could not be read whole is left out of the leads (not of the review).
  const change: Change = { ...listedChange, paths: listedChange.paths.filter((p) => !texts.unread.includes(p.path) && (p.status === "removed" || observable(p.path))) };
  evidence = [...evidence, ...texts.records];
  const { files, hunks } = changeFiles(change, evidence);
  const g = groundworkState({ evidence, files, profile: KIT_PROFILE, base: change.base, maxSearched: KIT_PROFILE.limits.maxNewSymbols, inventory: false, baseExport: false, ...(opts.retryable !== undefined ? { retryable: opts.retryable } : {}) });
  switch (g.state) {
    case "observe":
      return { state: "observe", paths: g.paths };
    case "run":
      return { state: "run", commands: g.commands, why: g.why };
    case "failed":
      return { state: "failed", problems: g.problems, refs: g.refs };
    case "incompatible":
      return { state: "ready", leads: [], records: [], changed, notes: [`no leads: ${g.problem}`] };
    default:
      break;
  }
  const m = measurementState(evidence, files, KIT_PROFILE, opts.retryable, opts.toolRoot, { hunks, base: change.base });
  switch (m.state) {
    case "observe":
      return { state: "observe", paths: m.paths };
    case "tools":
      return { state: "tools", batches: m.batches, hunks: m.hunks };
    case "baseFiles":
      return { state: "baseFiles", commands: m.commands };
    case "baseTools":
      return { state: "baseTools", batches: m.batches, base: m.base };
    case "failed":
      return { state: "failed", problems: m.problems, refs: m.refs };
    case "ready":
    case "none":
      break;
    default:
      return { state: "failed", problems: [`the static measurements asked for ${m.state}, which issue-fix does not run`], refs: [] };
  }
  const records = m.state === "ready" ? m.records : [];
  const groundwork = g.groundwork;
  const newSymbols = groundwork.symbols.filter((s) => s.change === "new").length;
  const searched = newSymbols <= KIT_PROFILE.limits.maxNewSymbols;
  const scope = new Set(changed);
  const leads = computeLeads({ records, groundwork, changes: [], scope, changed: scope, similarity: REUSE_SIMILARITY, searched });
  const notes = [...texts.unread.map((p) => `${p} not read whole, so it has no leads`), ...groundwork.notes, ...(searched ? [] : [`no reuse leads: the change adds ${newSymbols} symbols, past ${KIT_PROFILE.limits.maxNewSymbols}`]), ...(m.state === "ready" ? m.excluded.map((e) => `${e.path} not measured: ${e.reason}`) : [])];
  return { state: "ready", leads, records, changed, notes, groundwork };
}

/** The leads of the candidate whose evidence this is, when its groundwork is recorded whole; undefined otherwise. */
export function recordedLeads(evidence: readonly EvidenceRecord[]): Lead[] | undefined {
  const s = leadsState(evidence);
  return s.state === "ready" ? s.leads : undefined;
}

/** How much of the leads' text one assignment carries; the leads past it are not given (`givenLeads`). */
export const MAX_LEAD_CHARS = 16_000;

/**
 * The leads the maintainability reviewer's first pass is given: the kit's given ones (at most `MAX_LEADS`), in order, as many
 * as fit `MAX_LEAD_CHARS` whole (the first always). The graph lists exactly these, and the ledger reads the pass's statuses
 * against exactly these, so a lead past the bound is not given in either.
 */
export function givenLeads(leads: readonly Lead[]): Lead[] {
  const out: Lead[] = [];
  let used = 0;
  for (const l of leads) {
    if (!l.given) continue;
    const n = leadLine(l).length + 1;
    if (out.length > 0 && used + n > MAX_LEAD_CHARS) break;
    used += n;
    out.push(l);
  }
  return out;
}

/** What the correctness reviewer gets as context: the untested functions of the change. */
export const testGaps = (leads: readonly Lead[]): string[] => correctnessContext(leads);

// ---- rule files ----

/**
 * The effective rule entries of an aspect: the shipped ones with the shared review profile's (`projectReview.rules`) over them,
 * and for correctness the profile's own `review.rules` (what the change breaks) added to the rule of its language's files.
 */
export function ruleEntries(profile: Pick<Profile, "review" | "projectReview">, aspect: Aspect): RuleEntry[] {
  const entries = effectiveRules(aspect, profile.projectReview.rules[aspect]);
  const rules = aspect === "correctness" ? profileRules(profile) : [];
  if (rules.length === 0) return entries;
  const language = profile.review.language.trim().toLowerCase();
  const globs = new Set(RULE_GLOBS.filter((g) => g.language.toLowerCase().startsWith(language)).map((g) => g.path));
  if (globs.size === 0) globs.add("**");
  const extra = ` Also, for ${profile.review.language} files: ${rules.join(" ")}`;
  return entries.map((e) => (globs.has(e.path) ? { path: e.path, rule: `${e.rule}${extra}` } : e));
}

/** The text of `.graphloom/review/rules/<aspect>.json`, in the format open-code-review honors. */
export const ruleText = (profile: Pick<Profile, "review" | "projectReview">, aspect: Aspect): string => `${JSON.stringify({ merge_system_rule: false, rules: ruleEntries(profile, aspect) }, null, 2)}\n`;

/** The commands that write the three rule files, or the aspects whose file does not fit one command. */
export function ruleWriteCommands(profile: Pick<Profile, "review" | "projectReview">): { commands: EnvironmentCommand[]; unfit: Aspect[] } {
  const commands: EnvironmentCommand[] = [];
  const unfit: Aspect[] = [];
  for (const aspect of ASPECTS) {
    const c = writeTextFileCommand(rulesCommandId(aspect), rulesFile(aspect), ruleText(profile, aspect));
    if (c === undefined) unfit.push(aspect);
    else commands.push(c);
  }
  return { commands, unfit };
}

/**
 * The rule groups of an aspect over the changed files, from the bytes the latest successful write of its rule file wrote (the
 * candidate's evidence), or why there are none: not written as the profile gives it now, or a file under no entry.
 */
export function recordedRuleGroups(evidence: readonly EvidenceRecord[], profile: Pick<Profile, "review" | "projectReview">, aspect: Aspect, files: readonly string[]): { groups: RuleGroup[] } | { problem: string } {
  const run = commandRuns(evidence, rulesCommandId(aspect)).filter((r) => succeeded(r.command)).at(-1);
  const written = run === undefined ? undefined : writtenText(run.command.argv, rulesCommandId(aspect));
  if (written === undefined || written.text !== ruleText(profile, aspect)) return { problem: `the ${aspect} rule file was not written as the profile gives it` };
  // No list of the change (its listing could not be read whole): every entry, in order, each for the files its glob matches.
  if (files.length === 0) return { groups: (JSON.parse(written.text) as { rules: RuleEntry[] }).rules.map((e) => ({ path: e.path, rule: e.rule, files: [] })) };
  const g = ruleGroups(written.text, files);
  return g.state === "ok" ? { groups: g.groups } : { problem: `the ${aspect} rule file does not cover the change: ${g.problems.join("; ")}` };
}
