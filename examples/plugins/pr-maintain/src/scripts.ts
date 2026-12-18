// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The graph's three git jobs (docs/design-pr-maintain.md §6), run by the command executor in the run's worktree, and
 * the readers of what they report. Each script writes a line report to `$GRAPHLOOM_REPORT_FILE` (paths and diffs in
 * base64, since a path may hold any byte), bulky lines first so that the summary lines, which the command executor's
 * report tail keeps, come last. They are local git only: no fetch, no push, no hook (`core.hooksPath=/dev/null`).
 *
 * - `pr-status` (Inspect, read-only): where the pull request's head stands against its base's head: their merge base,
 *   whether the head is behind, and which files a rebase would leave conflicted (`git merge-tree`, nothing written).
 * - `pr-apply` (Integrate, writes the worktree): the pull request's change carried onto the run's base, which is the
 *   base branch's head: the three-way merge of the merge base, the base and the head, written into the worktree as the
 *   run's uncommitted change, conflicted files with both sides between markers; it reports both sides of each conflict,
 *   the commits the base brought, the pull request's commits and changed files, and the lines its test files add.
 * - `pr-compose` (Push, writes git objects and one local branch): the commits to push, on the run's base with exactly
 *   the checked tree (the worktree's whole state, as the run's candidate is): the pull request's commits replayed when each applies cleanly and the result is that tree, else
 *   one commit. Deterministic in its inputs (the committer date is the graph's), so a retry composes the same commit.
 */
import { MAX_CONFLICTS } from "./constants.js";

const PRELUDE = [
  "set -u",
  'out="${GRAPHLOOM_REPORT_FILE:?GraphLoom sets GRAPHLOOM_REPORT_FILE}"',
  'b64() { printf "%s" "$1" | base64 | tr -d "\\n"; }',
  'git() { command git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c gc.auto=0 "$@"; }',
].join("\n");

/** Every non-empty NUL-terminated field of a file after the first (`git merge-tree -z`'s tree), base64, one per line as `<prefix> <b64>`. */
const FIELDS = [
  "fields() {",
  "  xargs -0 -n1 sh -c 'printf \"%s\\n\" \"$(printf \"%s\" \"${1:-}\" | base64 | tr -d \"\\n\")\"' _ < \"$1\" | sed 1d | grep -v '^$' | sed \"s/^/$2 /\"",
  "}",
].join("\n");

/** `pr-status <base> <head>`. */
export const STATUS_SCRIPT = [
  PRELUDE,
  FIELDS,
  'B="$1"; H="$2"',
  'git cat-file -e "$H^{commit}" 2>/dev/null || { echo "head-missing" > "$out"; echo "the pull request\'s head $H is not in the repository" >&2; exit 0; }',
  'git cat-file -e "$B^{commit}" 2>/dev/null || { echo "base-missing" > "$out"; echo "the base $B is not in the repository" >&2; exit 0; }',
  'M=$(git merge-base "$B" "$H") || { echo "unrelated" > "$out"; exit 0; }',
  ': > "$out"',
  'if [ "$M" = "$B" ]; then printf "merge-base %s\\nincoming 0\\nbehind false\\nconflicts 0\\n" "$M" >> "$out"; exit 0; fi',
  'tmp=$(mktemp); trap \'rm -f "$tmp"\' EXIT',
  'git merge-tree --write-tree -z --name-only --no-messages --merge-base="$M" "$B" "$H" > "$tmp"; st=$?',
  '[ "$st" -le 1 ] || { echo "git merge-tree failed ($st)" >&2; exit 2; }',
  'fields "$tmp" conflict | head -n ' + String(MAX_CONFLICTS) + ' >> "$out"',
  'n=$(fields "$tmp" conflict | wc -l | tr -d " ")',
  'printf "merge-base %s\\nincoming %s\\nbehind true\\nconflicts %s\\n" "$M" "$(git rev-list --count "$M..$B")" "$n" >> "$out"',
].join("\n");

/** Bytes of each side's diff of the changelog `pr-apply` reports. */
export const CHANGELOG_DIFF_BYTES = 8_000;

/** `pr-apply <base> <head> <diff budget> <changelog path, or empty> -- <test suffix>...`. */
export const APPLY_SCRIPT = [
  PRELUDE,
  FIELDS,
  'B="$1"; H="$2"; budget="$3"; cl="$4"; shift 4; [ "${1:-}" = "--" ] && shift',
  'git cat-file -e "$H^{commit}" 2>/dev/null || { echo "head-missing" > "$out"; echo "the pull request\'s head $H is not in the repository" >&2; exit 0; }',
  'M=$(git merge-base "$B" "$H") || { echo "unrelated" > "$out"; exit 0; }',
  'cur=$(git rev-parse --verify -q HEAD) || cur=""',
  '[ "$cur" = "$B" ] || { echo "the worktree is at ${cur:-no commit}, not at the base $B" >&2; exit 2; }',
  'tmp=$(mktemp); trap \'rm -f "$tmp"\' EXIT',
  'git merge-tree --write-tree -z --name-only --no-messages --merge-base="$M" "$B" "$H" > "$tmp"; st=$?',
  '[ "$st" -le 1 ] || { echo "git merge-tree failed ($st)" >&2; exit 2; }',
  'tree=$(tr "\\000" "\\n" < "$tmp" | head -n 1)',
  // The merged tree into the worktree, then the index back to the base: the change stays uncommitted, as a base move leaves it.
  'git read-tree --reset -u "$tree" || exit 2',
  'git read-tree --reset "$B" || exit 2',
  ': > "$out"',
  // A file the change adds that the repository ignores (a force-added fixture) would drop out of the uncommitted change: reported, never lost silently.
  'git diff --name-only -z --diff-filter=A "$B" "$tree" | git check-ignore -z --stdin --no-index 2>/dev/null | xargs -0 -n1 sh -c \'printf "ignored-added %s\\n" "$(printf "%s" "$1" | base64 | tr -d "\\n")"\' _ | grep -v " $" >> "$out"',
  'n=$(fields "$tmp" conflict | wc -l | tr -d " ")',
  // The lines the pull request adds to its test files, for the regression tests it names (bounded).
  'git diff --name-only -z "$M" "$H" > "$tmp.changed"',
  'for suffix in "$@"; do',
  '  xargs -0 -n1 printf "%s\\n" < "$tmp.changed" | while IFS= read -r p; do',
  '    case "$p" in *"$suffix") ;; *) continue ;; esac',
  // The added lines of test files stop at 24 KB of report in all (the rest are named by `changed`, not shown).
  '    [ "$(wc -c < "$out" | tr -d " ")" -lt 24000 ] || continue',
  '    added=$(git diff --no-ext-diff --no-textconv -U0 "$M" "$H" -- "$p" | grep "^+" | grep -v "^+++" | head -c 2000)',
  '    [ -n "$added" ] && printf "added %s %s\\n" "$(b64 "$p")" "$(b64 "$added")" >> "$out"',
  "  done",
  "done",
  'rm -f "$tmp.changed"',
  // The changelog's diffs since the merge base, each side's (`-U0`), bounded, with their whole sizes: the changelog merge
  // and its check read the entries each side added.
  'if [ -n "$cl" ]; then',
  '  git diff --no-ext-diff --no-textconv -U0 "$M" "$H" -- "$cl" > "$tmp.co"; git diff --no-ext-diff --no-textconv -U0 "$M" "$B" -- "$cl" > "$tmp.ct"',
  '  printf "changelog %s %s %s %s\\n" "$(head -c ' + String(CHANGELOG_DIFF_BYTES) + ' "$tmp.co" | base64 | tr -d "\\n")" "$(head -c ' + String(CHANGELOG_DIFF_BYTES) + ' "$tmp.ct" | base64 | tr -d "\\n")" "$(wc -c < "$tmp.co" | tr -d " ")" "$(wc -c < "$tmp.ct" | tr -d " ")" >> "$out"',
  '  rm -f "$tmp.co" "$tmp.ct"',
  "fi",
  'git log --format="incoming-commit %H %s" -n 50 "$M..$B" >> "$out"',
  'git log --format="pr-commit %H %s" -n 50 "$M..$H" >> "$out"',
  // The conflicts last: the executor keeps only the report's tail (64 KiB), so what the hold decision needs must not be cut by a large added-lines section.
  'per=6000; [ "$n" -gt 0 ] && per=$((budget / n / 2)); [ "$per" -gt 6000 ] && per=6000',
  'fields "$tmp" path | head -n ' + String(MAX_CONFLICTS) + ' | while read -r _ p64; do',
  '  p=$(printf "%s" "$p64" | base64 -d)',
  '  ours=$(git diff --no-ext-diff --no-textconv "$M" "$H" -- "$p" | head -c "$per")',
  '  theirs=$(git diff --no-ext-diff --no-textconv "$M" "$B" -- "$p" | head -c "$per")',
  '  printf "conflict %s %s %s\\n" "$p64" "$(b64 "$ours")" "$(b64 "$theirs")" >> "$out"',
  "done",
  'printf "merge-base %s\\ntree %s\\nincoming %s\\npr-commits %s\\nchanged %s\\nconflicts %s\\n" "$M" "$tree" "$(git rev-list --count "$M..$B")" "$(git rev-list --count "$M..$H")" "$(git diff --name-only "$M" "$H" | wc -l | tr -d " ")" "$n" >> "$out"',
].join("\n");

/** `pr-compose <base> <head> <committer date> <branch prefix> <title>`. */
export const COMPOSE_SCRIPT = [
  PRELUDE,
  'B="$1"; H="$2"; when="$3"; prefix="$4"; title="$5"',
  'cur=$(git rev-parse --verify -q HEAD) || cur=""',
  '[ "$cur" = "$B" ] || { echo "the worktree is at ${cur:-no commit}, not at the base $B" >&2; exit 2; }',
  'index=$(mktemp -u); trap \'rm -f "$index"\' EXIT',
  // The worktree's whole state as a tree: what the run's candidate is, so what the checks ran on (nothing of the graph's own is in it).
  'GIT_INDEX_FILE="$index" git read-tree "$B" && GIT_INDEX_FILE="$index" git add -A -- . || exit 2',
  'tree=$(GIT_INDEX_FILE="$index" git write-tree) || exit 2',
  'if [ "$tree" = "$(git rev-parse "$B^{tree}")" ]; then printf "empty true\\ntree %s\\n" "$tree" > "$out"; exit 0; fi',
  'M=$(git merge-base "$B" "$H") || { echo "the head $H shares no history with the base $B" >&2; exit 2; }',
  'name=$(git config user.name || true); email=$(git config user.email || true)',
  // One commit with `$1` as its tree on `$2`, authored as `$3` was, its message on stdin; committed at the graph's instant.
  'commit() {',
  '  an=$(git log -1 --format=%an "$3"); ae=$(git log -1 --format=%ae "$3"); ad=$(git log -1 --format=%aI "$3")',
  '  GIT_AUTHOR_NAME="$an" GIT_AUTHOR_EMAIL="$ae" GIT_AUTHOR_DATE="$ad" GIT_COMMITTER_NAME="${name:-$an}" GIT_COMMITTER_EMAIL="${email:-$ae}" GIT_COMMITTER_DATE="$when" git commit-tree "$1" -p "$2"',
  "}",
  'mode=replayed; tip="$B"',
  'if [ "$(git rev-list --min-parents=2 --count "$M..$H")" -gt 0 ]; then mode=squashed; else',
  '  for c in $(git rev-list --reverse "$M..$H"); do',
  '    t=$(git merge-tree --write-tree --no-messages --merge-base="$c^" "$tip" "$c") || { mode=squashed; break; }',
  '    tip=$(git log -1 --format=%B "$c" | commit "$t" "$tip" "$c") || exit 2',
  "  done",
  '  [ "$mode" = replayed ] && [ "$(git rev-parse "$tip^{tree}")" = "$tree" ] || mode=squashed',
  "fi",
  'count=$(git rev-list --count "$M..$H")',
  'if [ "$mode" = squashed ]; then',
  '  if [ "$count" = 1 ]; then tip=$(git log -1 --format=%B "$H" | commit "$tree" "$B" "$H") || exit 2',
  // Every other distinct author (by email) of the squashed commits keeps the credit: a Co-authored-by trailer each.
  '  else he=$(git log -1 --format=%ae "$H" | tr "[:upper:]" "[:lower:]")',
  '    co=$(git log --reverse --format="%ae %an <%ae>" "$M..$H" | awk -v h="$he" \'{ e = tolower($1); if (e == h || seen[e]++) next; sub(/^[^ ]* /, ""); print "Co-authored-by: " $0 }\')',
  '    tip=$({ printf "%s\\n\\nRebased onto %s; the %s commits of the pull request, squashed because they did not replay onto it as they were:\\n\\n" "$title" "$(echo "$B" | cut -c1-12)" "$count"; git log --reverse --format="- %s" "$M..$H"; [ -z "$co" ] || printf "\\n%s\\n" "$co"; } | commit "$tree" "$B" "$H") || exit 2',
  "  fi",
  "fi",
  'branch="$prefix-$(echo "$tip" | cut -c1-12)"',
  'git update-ref "refs/heads/$branch" "$tip" || exit 2',
  'git log --format="commit-line %H %s" "$B..$tip" > "$out"',
  'printf "commit %s\\nmode %s\\ntree %s\\nbranch %s\\npr-commits %s\\n" "$tip" "$mode" "$tree" "$branch" "$count" >> "$out"',
].join("\n");

// ---------------------------------------------------------------------------
// Reading the reports

const decode = (b64: string): string => Buffer.from(b64, "base64").toString("utf8");
const HEX = /^[0-9a-f]{40,64}$/;

function lines(text: string): string[][] {
  return text.split("\n").filter((l) => l.trim() !== "").map((l) => l.split(" "));
}

function value(rows: string[][], key: string): string | undefined {
  return rows.filter((r) => r[0] === key).at(-1)?.[1];
}

export type StatusReport =
  | { kind: "head-missing" | "base-missing" | "unrelated" }
  | { kind: "status"; mergeBase: string; behind: boolean; incoming: number; conflicts: string[]; conflictTotal: number };

/** `pr-status`'s report, or undefined when it is not one (a truncated or foreign report). */
export function parseStatus(text: string): StatusReport | undefined {
  const rows = lines(text);
  const first = rows[0]?.[0];
  if (first === "head-missing" || first === "base-missing" || first === "unrelated") return { kind: first };
  const mergeBase = value(rows, "merge-base");
  const behind = value(rows, "behind");
  const conflictTotal = Number(value(rows, "conflicts"));
  const incoming = Number(value(rows, "incoming"));
  if (mergeBase === undefined || !HEX.test(mergeBase) || (behind !== "true" && behind !== "false") || !Number.isSafeInteger(conflictTotal) || !Number.isSafeInteger(incoming)) return undefined;
  return { kind: "status", mergeBase, behind: behind === "true", incoming, conflicts: rows.filter((r) => r[0] === "conflict").map((r) => decode(r[1] ?? "")), conflictTotal };
}

export interface Commit { commit: string; subject: string }

export interface ApplyReport {
  kind: "applied";
  mergeBase: string;
  tree: string;
  incoming: Commit[];
  incomingTotal: number;
  prCommits: Commit[];
  prCommitTotal: number;
  changedTotal: number;
  conflicts: Array<{ path: string; ours: string; theirs: string }>;
  conflictTotal: number;
  /** The lines the pull request adds to each changed test file, by path. */
  added: Array<{ path: string; lines: string }>;
  /** Files the change adds that the repository ignores: they cannot be carried as an uncommitted change. */
  ignoredAdded: string[];
  /** The changelog's `-U0` diffs since the merge base (the pull request's, the base's), when the profile names one; `complete` false when either was cut short. */
  changelog?: { ours: string; theirs: string; oursComplete: boolean; theirsComplete: boolean };
}

function commitRows(rows: string[][], key: string): Commit[] {
  return rows.filter((r) => r[0] === key && HEX.test(r[1] ?? "")).map((r) => ({ commit: r[1]!, subject: r.slice(2).join(" ") }));
}

/** `pr-apply`'s report, a missing head, or undefined when it is not one. */
export function parseApply(text: string): ApplyReport | { kind: "head-missing" | "unrelated" } | undefined {
  const rows = lines(text);
  const first = rows[0]?.[0];
  if (first === "head-missing" || first === "unrelated") return { kind: first };
  const mergeBase = value(rows, "merge-base");
  const tree = value(rows, "tree");
  const nums = ["incoming", "pr-commits", "changed", "conflicts"].map((k) => Number(value(rows, k)));
  if (mergeBase === undefined || !HEX.test(mergeBase) || tree === undefined || !HEX.test(tree) || nums.some((n) => !Number.isSafeInteger(n))) return undefined;
  return {
    kind: "applied",
    mergeBase,
    tree,
    incoming: commitRows(rows, "incoming-commit"),
    incomingTotal: nums[0]!,
    prCommits: commitRows(rows, "pr-commit"),
    prCommitTotal: nums[1]!,
    changedTotal: nums[2]!,
    conflicts: rows.filter((r) => r[0] === "conflict").map((r) => ({ path: decode(r[1] ?? ""), ours: decode(r[2] ?? ""), theirs: decode(r[3] ?? "") })),
    conflictTotal: nums[3]!,
    added: rows.filter((r) => r[0] === "added").map((r) => ({ path: decode(r[1] ?? ""), lines: decode(r[2] ?? "") })),
    ignoredAdded: rows.filter((r) => r[0] === "ignored-added" && r[1] !== undefined && r[1] !== "").map((r) => decode(r[1]!)),
    ...changelogRow(rows.filter((r) => r[0] === "changelog").at(-1)),
  };
}

function changelogRow(r: string[] | undefined): Pick<ApplyReport, "changelog"> {
  if (r === undefined) return {};
  const ours = decode(r[1] ?? "");
  const theirs = decode(r[2] ?? "");
  const total = (v: string | undefined): number => (Number.isSafeInteger(Number(v)) ? Number(v) : Infinity);
  return { changelog: { ours, theirs, oursComplete: Buffer.byteLength(ours) >= total(r[3]), theirsComplete: Buffer.byteLength(theirs) >= total(r[4]) } };
}

export type ComposeReport =
  | { kind: "empty"; tree: string }
  | { kind: "composed"; commit: string; mode: "replayed" | "squashed"; tree: string; branch: string; prCommits: number; commits: Commit[] };

/** `pr-compose`'s report, or undefined when it is not one. */
export function parseCompose(text: string): ComposeReport | undefined {
  const rows = lines(text);
  const tree = value(rows, "tree");
  if (tree === undefined || !HEX.test(tree)) return undefined;
  if (value(rows, "empty") === "true") return { kind: "empty", tree };
  const commit = value(rows, "commit");
  const mode = value(rows, "mode");
  const branch = value(rows, "branch");
  const prCommits = Number(value(rows, "pr-commits"));
  if (commit === undefined || !HEX.test(commit) || (mode !== "replayed" && mode !== "squashed") || branch === undefined || !Number.isSafeInteger(prCommits)) return undefined;
  return { kind: "composed", commit, mode, tree, branch, prCommits, commits: commitRows(rows, "commit-line") };
}
