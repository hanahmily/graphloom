// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The changelog after an integration (docs/design-pr-maintain.md §13.5, docs/design-issue-fix-graph.md "The changelog
 * after an integration"), for a profile `changelog` with the rule `first-release-section-entry`: a list entry in the
 * file's first `## ` section. Shared by issue-fix's Integrate and pr-maintain's Integrate. Pure: no file, process or
 * network; the graph observes the file, and one small command job writes what this module computed.
 *
 * - **Entries.** An entry is a top-level list item (`- `, `* `, `+ `, `1. `) with its indented continuation lines; two
 *   entries are the same when their text, trimmed and with whitespace collapsed, is the same.
 * - **The deterministic merge** (`settleChangelog`). Parallel changes that each add an entry conflict on every merge;
 *   the right resolution is "keep both, once". When the changelog conflicted and the change only added entries (and
 *   `### ` headings or blank lines), it takes the base's side of every conflict and places the change's entries that
 *   are not already in the first section there, each in the subsection (`### ` heading) the change put it in. With no
 *   conflict, the same placement moves an entry a clean text rebase left under a released section (the base released
 *   meanwhile and added a new first section) into the current first section: the relocation is part of the same step.
 *   A missing subsection is created only when the file already uses that heading somewhere or the change added it;
 *   it never invents one. It does not apply (and says why) when the change edits or removes lines, its diff is not
 *   complete, the conflict markers are malformed, the file has no `## ` section, or the first section holds a line that
 *   is neither a heading, a list entry nor blank.
 * - **The check** (`checkChangelog`), after every integration, conflicted or not: every entry the change added appears
 *   exactly once in the current first section, and every entry the base added there appears as often as the base has
 *   it (once): nothing dropped, nothing doubled. An entry both sides added is the base's. An identical line in an older
 *   release is history, not a duplicate.
 */
import type { EvidenceRecord } from "@graphloom/sdk";
import { commandRuns, isObject, succeeded } from "./evidence.js";
import { hasConflictMarkers } from "./integration.js";

/** The command id of the job that writes the merged changelog into the worktree. */
export const CHANGELOG_WRITE_COMMAND = "changelog-write";
/** The largest changelog the merge writes (its base64 goes into the write job's arguments, within the executor's input bound). */
export const MAX_CHANGELOG_WRITE_BYTES = 150_000;
/** Characters of base64 in one argument of the write command (the command executor takes at most 4,096 per argument). */
const CHUNK_CHARS = 4_000;

/** One entry: its lines as the file has them, and the text it is compared by. */
export interface ChangelogEntry {
  key: string;
  lines: string[];
}

/** What a diff of the changelog adds: its entries, the `### ` headings it adds, and what else it does (anything but adding entries). */
export interface AddedEntries {
  entries: ChangelogEntry[];
  headings: string[];
  /** Lines the diff removes, and added lines that are neither an entry, a heading nor blank: the diff does more than add entries. */
  edits: string[];
  /** False when the diff was cut short (a clipped record): its entries may be missing some. */
  complete: boolean;
}

/** The text an entry is compared by: its lines joined, trimmed, whitespace collapsed. */
export const entryKey = (lines: readonly string[]): string => lines.join(" ").replace(/\s+/g, " ").trim();

const ENTRY_START = /^ ?(?:[-*+]|\d{1,9}[.)])[ \t]+\S/;
const SECTION = /^## \S/;
const SUBSECTION = /^### \S/;
const HEADING = /^#{1,6}(?:[ \t]|$)/;
const blank = (line: string): boolean => line.trim() === "";
const indented = (line: string): boolean => /^[ \t]+\S/.test(line);
const title = (line: string): string => line.replace(/^#+[ \t]*/, "").trim();
const clip = (text: string, max = 120): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);
/** The marker a clipped diff ends with (the controller's refresh record, `clip`). */
const CLIPPED = /\n\.\.\. \(\d+ more characters\)\s*$/;

/** The entries, headings and edits of a unified diff of the changelog (any context, `-U0` included). */
export function addedEntries(diff: string, complete = true): AddedEntries {
  const entries: ChangelogEntry[] = [];
  const headings: string[] = [];
  const edits: string[] = [];
  let open: string[] | undefined;
  const close = (): void => {
    if (open !== undefined) entries.push({ key: entryKey(open), lines: open });
    open = undefined;
  };
  let inHunk = false;
  for (const raw of diff.replace(CLIPPED, "").split("\n")) {
    if (raw.startsWith("diff --git ")) { close(); inHunk = false; continue; }
    if (raw.startsWith("@@")) { close(); inHunk = true; continue; }
    if (!inHunk || raw.startsWith("\\")) continue;
    if (raw.startsWith("+")) {
      const line = raw.slice(1);
      if (blank(line)) { close(); continue; }
      if (SUBSECTION.test(line)) { close(); headings.push(title(line)); continue; }
      if (ENTRY_START.test(line)) { close(); open = [line]; continue; }
      if (indented(line) && open !== undefined) { open.push(line); continue; }
      close();
      edits.push(`adds "${clip(line.trim())}"`);
      continue;
    }
    close();
    if (raw.startsWith("-")) edits.push(`removes "${clip(raw.slice(1).trim())}"`);
  }
  close();
  return { entries, headings, edits, complete: complete && !CLIPPED.test(diff) };
}

// ---------------------------------------------------------------------------
// The file's structure

interface Section {
  /** The `## ` heading's line, and the section's body `[start, end)`. */
  heading: number;
  start: number;
  end: number;
}

interface Located {
  start: number;
  end: number;
  key: string;
  /** The `### ` heading's title the entry sits under, within its section; undefined directly under the `## ` heading. */
  subsection?: string;
}

interface Body {
  entries: Located[];
  /** `### ` headings: line and title. */
  subsections: Array<{ line: number; title: string }>;
  /** Lines that are neither a heading, a list entry, a continuation nor blank. */
  loose: number[];
}

function sections(lines: readonly string[]): Section[] {
  const at = lines.flatMap((l, i) => (SECTION.test(l) ? [i] : []));
  return at.map((h, i) => ({ heading: h, start: h + 1, end: at[i + 1] ?? lines.length }));
}

function body(lines: readonly string[], from: number, to: number): Body {
  const entries: Located[] = [];
  const subsections: Body["subsections"] = [];
  const loose: number[] = [];
  let subsection: string | undefined;
  let open: { start: number; end: number } | undefined;
  const close = (): void => {
    if (open !== undefined) entries.push({ ...open, key: entryKey(lines.slice(open.start, open.end)), ...(subsection !== undefined ? { subsection } : {}) });
    open = undefined;
  };
  for (let i = from; i < to; i += 1) {
    const line = lines[i]!;
    if (blank(line)) { close(); continue; }
    if (SUBSECTION.test(line)) { close(); subsection = title(line); subsections.push({ line: i, title: subsection }); continue; }
    if (HEADING.test(line)) { close(); loose.push(i); continue; }
    if (ENTRY_START.test(line)) { close(); open = { start: i, end: i + 1 }; continue; }
    if (indented(line) && open !== undefined) { open.end = i + 1; continue; }
    close();
    loose.push(i);
  }
  close();
  return { entries, subsections, loose };
}

/** Both sides of a conflicted file: the base's (the upper side of each conflict) and the change's (the lower side). */
interface Views {
  base: string[];
  change: string[];
  /** For each line of `change`: the index of the same line in `base`, or -1 for a line only the change side has. */
  changeToBase: number[];
  conflicts: number;
}

/**
 * The two sides of a file with conflict markers. `git merge-tree <base> <change>`, as the controller's refresh and
 * pr-maintain's `pr-apply` run it, writes the base's side first; a diff3 section (`|||||||`) is skipped.
 */
function views(lines: readonly string[]): Views | { problem: string } {
  const base: string[] = [];
  const change: string[] = [];
  const changeToBase: number[] = [];
  let state: "outside" | "upper" | "ancestor" | "lower" = "outside";
  let conflicts = 0;
  for (const line of lines) {
    const open = /^<{7}(?: |$)/.test(line);
    const mid = /^={7}$/.test(line);
    const ancestor = /^\|{7}(?: |$)/.test(line);
    const shut = /^>{7}(?: |$)/.test(line);
    if (state === "outside") {
      if (open) { state = "upper"; conflicts += 1; continue; }
      if (mid || ancestor || shut) return { problem: "a conflict marker stands outside a conflict" };
      changeToBase.push(base.length);
      base.push(line);
      change.push(line);
      continue;
    }
    if (open) return { problem: "a conflict opens inside another" };
    if (state === "upper") {
      if (ancestor) { state = "ancestor"; continue; }
      if (mid) { state = "lower"; continue; }
      if (shut) return { problem: "a conflict closes before its second side" };
      base.push(line);
      continue;
    }
    if (state === "ancestor") {
      if (mid) { state = "lower"; continue; }
      if (shut) return { problem: "a conflict closes before its second side" };
      continue;
    }
    if (shut) { state = "outside"; continue; }
    if (mid || ancestor) return { problem: "a conflict has more than two sides" };
    changeToBase.push(-1);
    change.push(line);
  }
  if (state !== "outside") return { problem: "a conflict is not closed" };
  return { base, change, changeToBase, conflicts };
}

function splitText(text: string): { lines: string[]; eol: boolean } {
  const eol = text.endsWith("\n");
  const lines = (eol ? text.slice(0, -1) : text).split("\n");
  return { lines: text === "" ? [] : lines, eol: eol || text === "" };
}
const joinText = (lines: readonly string[], eol: boolean): string => (lines.length === 0 ? "" : `${lines.join("\n")}${eol ? "\n" : ""}`);

/** Every entry of the file, by section index (0 is the first `## ` section; -1 the text before it). */
function allEntries(lines: readonly string[]): Array<Located & { section: number }> {
  const secs = sections(lines);
  const pre = body(lines, 0, secs[0]?.heading ?? lines.length).entries.map((e) => ({ ...e, section: -1 }));
  return [...pre, ...secs.flatMap((s, i) => body(lines, s.start, s.end).entries.map((e) => ({ ...e, section: i })))];
}

// ---------------------------------------------------------------------------
// The merge

export type Settled =
  | { kind: "unchanged"; notes: string[] }
  | { kind: "merged"; text: string; notes: string[] }
  | { kind: "not-applicable"; reason: string };

/**
 * The deterministic merge and relocation. `text` is the changelog as the integration left it (with conflict markers
 * when it conflicted); `change` what the change's diff adds; `base` what the base's diff adds, when known. Returns the
 * file with every one of the change's entries once in the current first section, the base's side of every conflict
 * kept; or why it cannot.
 */
export function settleChangelog(args: { text: string; change: AddedEntries; base?: AddedEntries }): Settled {
  const { change } = args;
  const { lines, eol } = splitText(args.text);
  const conflicted = hasConflictMarkers(args.text);
  const v = conflicted ? views(lines) : { base: [...lines], change: [...lines], changeToBase: lines.map((_, i) => i), conflicts: 0 };
  if ("problem" in v) return { kind: "not-applicable", reason: `its conflict markers cannot be read: ${v.problem}` };
  if (conflicted) {
    if (change.edits.length > 0) return { kind: "not-applicable", reason: `the change does more than add entries to it: it ${change.edits.slice(0, 3).join(", ")}` };
    if (!change.complete) return { kind: "not-applicable", reason: "the change's diff of it was cut short, so its entries are not all known" };
    // Every line of the change's side the merge drops must be accounted for: a diff that reads as adding nothing (a
    // format the parser does not know) would otherwise lose the change's entries.
    if (change.entries.length === 0) return { kind: "not-applicable", reason: "the change's diff of it adds no entry the merge can read" };
  }
  if (sections(v.base).length === 0) return { kind: "not-applicable", reason: 'it has no "## " section' };
  const baseOwn = new Set((args.base?.entries ?? []).map((e) => e.key));
  const known = new Set([...change.headings, ...v.base.filter((l) => SUBSECTION.test(l)).map(title), ...v.change.filter((l) => SUBSECTION.test(l)).map(title)]);

  // Where the change put each of its entries: its subsection, and the line of its copy in the base's side when the
  // copy is there (outside every conflict), which a relocation moves; otherwise the entry is inserted.
  const changeEntries = allEntries(v.change);
  const changeSecs = sections(v.change);
  interface Plan { entry: ChangelogEntry; subsection?: string; order: string[]; copyAt?: number }
  const plans: Plan[] = [];
  const seen = new Set<string>();
  for (const entry of change.entries) {
    if (seen.has(entry.key)) continue;
    seen.add(entry.key);
    const found = changeEntries.filter((e) => e.key === entry.key);
    const own = found.find((e) => e.section === 0) ?? found[0];
    if (own === undefined) {
      if (baseOwn.has(entry.key)) continue;
      return { kind: "not-applicable", reason: `the change's entry "${clip(entry.key)}" is not in the file` };
    }
    const sec = changeSecs[own.section];
    const order = sec === undefined ? [] : body(v.change, sec.start, sec.end).subsections.map((s) => s.title);
    // The change's copy is on the base's side only when every one of its lines is (outside every conflict), in order:
    // an entry whose continuation conflicted shares its first line with another entry of the base's, which is not it.
    const span = Array.from({ length: own.end - own.start }, (_, i) => v.changeToBase[own.start + i] ?? -1);
    const mapped = span.every((at, i) => at >= 0 && at === span[0]! + i) ? span[0]! : -1;
    plans.push({ entry: { key: entry.key, lines: v.change.slice(own.start, own.end) }, ...(own.subsection !== undefined ? { subsection: own.subsection } : {}), order, ...(mapped >= 0 ? { copyAt: mapped } : {}) });
  }

  // Lines carry identity, so a planned copy is found again after earlier edits moved it.
  type Line = { text: string; copyOf?: string };
  const out: Line[] = v.base.map((text) => ({ text }));
  for (const p of plans) if (p.copyAt !== undefined) for (let i = p.copyAt; i < p.copyAt + p.entry.lines.length && i < out.length; i += 1) out[i]!.copyOf = p.entry.key;
  const notes: string[] = [];
  const texts = (): string[] => out.map((l) => l.text);
  for (const p of plans) {
    const t = texts();
    const first = sections(t)[0]!;
    const b = body(t, first.start, first.end);
    const inFirst = b.entries.filter((e) => e.key === p.entry.key);
    if (inFirst.length > 0) {
      // Already there (both sides added it, or the change's copy carried over): once, the first occurrence kept.
      for (const extra of inFirst.slice(1).reverse()) out.splice(extra.start, extra.end - extra.start);
      if (inFirst.length > 1) notes.push(`"${clip(p.entry.key, 60)}" was in ${t[first.heading]!.trim()} ${inFirst.length} times; kept once`);
      continue;
    }
    if (baseOwn.has(p.entry.key) && allEntries(t).some((e) => e.key === p.entry.key)) {
      notes.push(`"${clip(p.entry.key, 60)}" is the base's own entry already; left where the base has it`);
      continue;
    }
    if (b.loose.length > 0) return { kind: "not-applicable", reason: `its first section ${t[first.heading]!.trim()} holds a line that is neither a heading, a list entry nor blank ("${clip(t[b.loose[0]!]!.trim(), 60)}")` };
    // A copy outside the first section (a release on the base left it under a released version) moves.
    const copy = out.findIndex((l) => l.copyOf === p.entry.key);
    let moved: string | undefined;
    const span = copy >= 0 ? allEntries(t).find((e) => e.start === copy) : undefined;
    if (copy >= first.end && span !== undefined && span.key === p.entry.key) {
      const secs = sections(t);
      moved = t[secs.filter((s) => s.heading < copy).at(-1)!.heading]!.trim();
      out.splice(copy, span.end - span.start);
      // No doubled blank line where it was.
      if (copy > 0 && copy < out.length && blank(out[copy - 1]!.text) && blank(out[copy]!.text)) out.splice(copy, 1);
    }
    const placed = insertEntry(out, p, known);
    if (placed === undefined) return { kind: "not-applicable", reason: `the first section has no "### ${p.subsection}" subsection, and the file uses no such heading to create it under` };
    notes.push(moved !== undefined ? `moved "${clip(p.entry.key, 60)}" from ${moved} to ${placed}` : `added "${clip(p.entry.key, 60)}" to ${placed}`);
  }
  const text = joinText(texts(), eol);
  return text === args.text ? { kind: "unchanged", notes } : { kind: "merged", text, notes };
}

/** Inserts the planned entry into the first section, in its subsection (created when the file knows that heading); where it went, or undefined. */
function insertEntry(out: Array<{ text: string }>, p: { entry: ChangelogEntry; subsection?: string; order: string[] }, known: ReadonlySet<string>): string | undefined {
  const t = out.map((l) => l.text);
  const first = sections(t)[0]!;
  const b = body(t, first.start, first.end);
  const heading = t[first.heading]!.trim();
  const add = (at: number, lines: string[]): void => void out.splice(at, 0, ...lines.map((text) => ({ text })));
  const gapBefore = (at: number): boolean => at < t.length && !blank(t[at]!);
  /** After the last entry of a region, or right below its heading (a blank line between) when it has none. */
  const intoRegion = (headingLine: number, entries: Located[]): void => {
    const last = entries.at(-1);
    if (last !== undefined) return add(last.end, p.entry.lines);
    const next = headingLine + 1;
    add(next, ["", ...p.entry.lines, ...(gapBefore(next) ? [""] : [])]);
  };
  if (p.subsection === undefined) {
    intoRegion(first.heading, b.entries.filter((e) => e.subsection === undefined));
    return heading;
  }
  const s = b.subsections.find((x) => x.title === p.subsection);
  if (s !== undefined) {
    intoRegion(s.line, b.entries.filter((e) => e.start > s.line && e.subsection === p.subsection && !b.subsections.some((o) => o.line > s.line && o.line < e.start)));
    return `${heading} / ### ${p.subsection}`;
  }
  if (!known.has(p.subsection)) return undefined;
  // A new subsection: before the first of the first section's subsections that comes after it in the order the change's
  // section has them, else at the end of the first section.
  const later = p.order.includes(p.subsection) ? p.order.slice(p.order.indexOf(p.subsection) + 1) : [];
  const before = b.subsections.find((x) => later.includes(x.title));
  const created = [`### ${p.subsection}`, "", ...p.entry.lines];
  if (before !== undefined) {
    add(before.line, [...(blank(t[before.line - 1] ?? "") ? [] : [""]), ...created, ""]);
  } else {
    let last = first.end - 1;
    while (last > first.heading && blank(t[last]!)) last -= 1;
    add(last + 1, ["", ...created, ...(gapBefore(last + 1) ? [""] : [])]);
  }
  return `${heading} / ### ${p.subsection} (created)`;
}

// ---------------------------------------------------------------------------
// The check

export type ChangelogCheck = { ok: true; summary: string } | { ok: false; problems: string[] };

/**
 * Every entry the change added appears exactly once in the current first section; every entry the base added that the
 * base has in its first section appears there as often as the base has it. `baseline` is the file as the integration
 * left it (with conflict markers when it conflicted), whose base side says what the base has.
 */
export function checkChangelog(args: { text: string; change: AddedEntries; base?: AddedEntries; baseline?: string }): ChangelogCheck {
  if (hasConflictMarkers(args.text)) return { ok: false, problems: ["it still holds conflict markers"] };
  const { lines } = splitText(args.text);
  const secs = sections(lines);
  if (secs.length === 0) return { ok: false, problems: ['it has no "## " section'] };
  const first = secs[0]!;
  const heading = lines[first.heading]!.trim();
  const counts = new Map<string, number>();
  for (const e of body(lines, first.start, first.end).entries) counts.set(e.key, (counts.get(e.key) ?? 0) + 1);
  const everywhere = allEntries(lines);
  const baseOwn = new Set((args.base?.entries ?? []).map((e) => e.key));
  const mineKeys = new Set(args.change.entries.map((e) => e.key));
  const problems: string[] = [];
  const checked = new Set<string>();
  for (const e of args.change.entries) {
    if (checked.has(e.key)) continue;
    checked.add(e.key);
    const n = counts.get(e.key) ?? 0;
    if (baseOwn.has(e.key)) {
      if (!everywhere.some((x) => x.key === e.key)) problems.push(`the entry "${clip(e.key)}", which both sides added, is missing`);
      continue;
    }
    if (n === 1) continue;
    if (n > 1) { problems.push(`the change's entry "${clip(e.key)}" appears ${n} times in ${heading}`); continue; }
    const elsewhere = everywhere.find((x) => x.key === e.key);
    problems.push(elsewhere !== undefined && elsewhere.section > 0
      ? `the change's entry "${clip(e.key)}" is under ${lines[secs[elsewhere.section]!.heading]!.trim()}, a released section, not the current ${heading}`
      : `the change's entry "${clip(e.key)}" is not in the current ${heading}`);
  }
  if (args.base !== undefined && args.baseline !== undefined) {
    const split = splitText(args.baseline).lines;
    const v = hasConflictMarkers(args.baseline) ? views(split) : { base: split };
    if (!("problem" in v)) {
      const bsecs = sections(v.base);
      const had = new Map<string, number>();
      if (bsecs[0] !== undefined) for (const e of body(v.base, bsecs[0].start, bsecs[0].end).entries) had.set(e.key, (had.get(e.key) ?? 0) + 1);
      for (const e of args.base.entries) {
        if (checked.has(`base:${e.key}`)) continue;
        checked.add(`base:${e.key}`);
        // An entry both sides added is once, however a clean text merge doubled it; one only the base added counts as the
        // base has it (the change added none of it, so the file as the integration left it has the base's count).
        const had_ = had.get(e.key) ?? 0;
        const expected = mineKeys.has(e.key) ? Math.min(had_, 1) : had_;
        if (expected === 0) continue;
        const n = counts.get(e.key) ?? 0;
        if (n !== expected) problems.push(n === 0 ? `the base's entry "${clip(e.key)}" was dropped from ${heading}` : `the base's entry "${clip(e.key)}" appears ${n} times in ${heading}, the base has it ${expected === 1 ? "once" : `${expected} times`}`);
      }
    }
  }
  if (problems.length > 0) return { ok: false, problems };
  const mine = new Set(args.change.entries.map((e) => e.key)).size;
  return { ok: true, summary: `${heading} holds ${mine === 0 ? "no entry of the change" : mine === 1 ? "the change's entry once" : `each of the change's ${mine} entries once`}${args.base !== undefined && args.base.entries.length > 0 ? ", and the base's entries as the base has them" : ""}` };
}

// ---------------------------------------------------------------------------
// The write job, and the step a graph takes

/** The command that writes `text` into `path` of the worktree: base64 in bounded arguments, decoded by `base64 -d`. */
export function changelogWriteCommand(path: string, text: string): { id: string; argv: string[] } {
  const b64 = Buffer.from(text, "utf8").toString("base64");
  const chunks: string[] = [];
  for (let i = 0; i < b64.length; i += CHUNK_CHARS) chunks.push(b64.slice(i, i + CHUNK_CHARS));
  const script = 'set -eu\np="$1"; shift\nprintf "%s" "$@" | base64 -d > "$p"';
  return { id: CHANGELOG_WRITE_COMMAND, argv: ["sh", "-c", script, CHANGELOG_WRITE_COMMAND, path, ...chunks] };
}

/** The text a write command of `path` wrote, from its arguments; undefined when the run is not one. */
function writtenText(argv: readonly string[], path: string): string | undefined {
  if (argv[3] !== CHANGELOG_WRITE_COMMAND || argv[4] !== path) return undefined;
  return Buffer.from(argv.slice(5).join(""), "base64").toString("utf8");
}

export type ChangelogStep =
  /** Observe the changelog on the current change. */
  | { kind: "observe"; reason: string }
  /** Write the merged changelog (`command`, a job of its own in the node, writing only `path`). */
  | { kind: "write"; command: { id: string; argv: string[] }; reason: string }
  /** Nothing to do, or done and checked. */
  | { kind: "settled"; reason: string; refs: string[]; wrote: boolean }
  /** The merge cannot apply to a conflicted changelog: a resolver (or the maintainer) settles it. */
  | { kind: "not-applicable"; reason: string; refs: string[] }
  /** The check fails, or the write failed. */
  | { kind: "failed"; reason: string; problems: string[]; refs: string[] };

const fileRecord = (e: EvidenceRecord, path: string): string | undefined =>
  e.kind === "file" && isObject(e.payload) && e.payload.path === path ? String(e.payload.bytes ?? "") : undefined;

/**
 * Where the changelog stands after one integration (a carry of the change onto a base), from the evidence alone, so a
 * graph routes on it and a validator judges it alike:
 *
 * 1. the file is observed once right after the carry (`since` is the evidence after it): what the integration left;
 * 2. when that needs the merge or a relocation, one write job writes the result (`changelog-write`);
 * 3. the file is observed on the current change and checked.
 *
 * `conflicted`: the carry left the changelog conflicted. `resolved`: someone else (a resolver, Fix) settled the
 * conflict, so a merge that cannot apply only checks the result. `change` and `base` are the diffs of the changelog the
 * change and the base made since their merge base (undefined when unknown); `changeComplete` false when the change's
 * diff was cut short.
 */
export function changelogStep(args: {
  path: string;
  since: readonly EvidenceRecord[];
  digest: string | undefined;
  change: string | undefined;
  changeComplete?: boolean;
  base?: string;
  conflicted: boolean;
  resolved?: boolean;
}): ChangelogStep {
  const { path, since, digest } = args;
  const change = addedEntries(args.change ?? "", args.changeComplete ?? true);
  if (change.entries.length === 0 && !args.conflicted) return { kind: "settled", reason: `the change adds no entry to ${path}`, refs: [], wrote: false };
  const firstSeen = since.find((e) => fileRecord(e, path) !== undefined);
  if (firstSeen === undefined) return { kind: "observe", reason: `observe ${path} as the integration left it` };
  const left = fileRecord(firstSeen, path)!;
  const base = args.base !== undefined ? addedEntries(args.base) : undefined;
  const refs = [firstSeen.ref];
  if (args.change === undefined && args.conflicted && args.resolved !== true) return { kind: "not-applicable", reason: `the change's diff of ${path} is not recorded, so its entries are not known`, refs };
  const writes = commandRuns(since, CHANGELOG_WRITE_COMMAND).filter((r) => writtenText(r.command.argv, path) !== undefined);
  const write = writes.at(-1);
  const current = (): { record: EvidenceRecord; bytes: string } | undefined => {
    const r = [...since].reverse().find((e) => fileRecord(e, path) !== undefined && e.candidateDigest === digest);
    return r === undefined ? undefined : { record: r, bytes: fileRecord(r, path)! };
  };
  const check = (text: string, at: EvidenceRecord, wrote: boolean, done: string): ChangelogStep => {
    const verdict = checkChangelog({ text, change, ...(base !== undefined ? { base } : {}), baseline: left });
    const all = [...refs, ...(at !== firstSeen ? [at.ref] : [])];
    if (verdict.ok) return { kind: "settled", reason: `${done}: ${verdict.summary}`, refs: all, wrote };
    return { kind: "failed", reason: `${path} after the integration: ${verdict.problems.join("; ")}`, problems: verdict.problems, refs: all };
  };
  if (write !== undefined) {
    const wroteRefs = [...refs, write.record.ref];
    if (!succeeded(write.command)) return { kind: "failed", reason: `${path} could not be written: ${write.command.stderrTail.trim().slice(-300) || `exit ${write.command.exitCode}`}`, problems: ["the write failed"], refs: wroteRefs };
    const now = current();
    if (now === undefined) return { kind: "observe", reason: `observe ${path} as the merge wrote it, on the current change` };
    const expected = writtenText(write.command.argv, path)!;
    if (now.bytes !== expected && !args.resolved) return { kind: "failed", reason: `${path} is not what the merge wrote: something changed it since`, problems: ["changed after the write"], refs: [...wroteRefs, now.record.ref] };
    const r = check(now.bytes, now.record, true, `${path} merged deterministically`);
    return r.kind === "settled" || r.kind === "failed" ? { ...r, refs: [...new Set([...r.refs, write.record.ref])] } : r;
  }
  const settled = settleChangelog({ text: left, change, ...(base !== undefined ? { base } : {}) });
  if (settled.kind === "not-applicable") {
    if (args.conflicted && args.resolved !== true) return { kind: "not-applicable", reason: `the deterministic merge of ${path} does not apply: ${settled.reason}`, refs };
    const now = current();
    if (now === undefined) return { kind: "observe", reason: `observe ${path} on the current change to check it` };
    const r = check(now.bytes, now.record, false, `${path} settled`);
    return r.kind === "failed" ? { ...r, reason: `${r.reason} (the deterministic merge does not apply: ${settled.reason})` } : r;
  }
  if (settled.kind === "merged" && !args.resolved) {
    if (Buffer.byteLength(settled.text, "utf8") > MAX_CHANGELOG_WRITE_BYTES) {
      const why = `${path} is larger than the ${MAX_CHANGELOG_WRITE_BYTES} bytes the merge writes`;
      if (args.conflicted) return { kind: "not-applicable", reason: why, refs };
      return { kind: "failed", reason: why, problems: [why], refs };
    }
    return { kind: "write", command: changelogWriteCommand(path, settled.text), reason: `${args.conflicted ? "merge" : "place the change's entries in"} ${path} deterministically: ${settled.notes.join("; ") || "the base's side kept"}` };
  }
  const now = current();
  if (now === undefined) return { kind: "observe", reason: `observe ${path} on the current change to check it` };
  return check(now.bytes, now.record, false, `${path} needs no merge`);
}
