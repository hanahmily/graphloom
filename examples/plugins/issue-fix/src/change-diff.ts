// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The exact change as a file for the read-only readers (docs/design-issue-fix-graph.md, "What a read-only reader can
 * see"). The verifier, the reproduction and the acceptance reader read files and have no shell: their jobs declare no
 * bwrap confinement, so the Claude Code permission policy denies every shell command. What a change removed is visible
 * only in its diff, so a command of the graph writes it below `.graphloom/review/`, which Git ignores, before the job:
 * the base against the worktree (untracked files included) or against the delivered commit, renames detected.
 */
import type { EnvironmentCommand } from "@graphloom/sdk";
import { succeeded, type CommandRun } from "./evidence.js";
import { ISSUES_DIR } from "./issues.js";
import { REVIEW_DIR } from "./kit/constants.js";

export const CHANGE_DIFF = "change-diff";
/** Files without a readable diff the assignment names; the count is always whole. */
const MAX_OPAQUE = 20;

// The worktree is staged into a throwaway index and object directory: neither the run's index nor its objects change.
const SCRIPT = [
  "set -eu",
  'dest="$1"; base="$2"; head="$3"',
  'tmp="$(mktemp -d)"; trap \'rm -rf "$tmp"\' EXIT',
  "g() { git -c core.hooksPath=/dev/null -c core.quotePath=false \"$@\"; }",
  'if [ "$head" = - ]; then',
  '  objects="$(cd "$(git rev-parse --git-path objects)" && pwd)"; mkdir "$tmp/objects"',
  '  export GIT_INDEX_FILE="$tmp/index" GIT_OBJECT_DIRECTORY="$tmp/objects" GIT_ALTERNATE_OBJECT_DIRECTORIES="$objects"',
  '  g read-tree HEAD; g add -A -- .; head="$(g write-tree)"',
  "fi",
  `d() { g diff --no-color --no-ext-diff --no-textconv -M "$@" "$base" "$head" -- . ":(exclude)${ISSUES_DIR}"; }`,
  'd > "$tmp/diff"; d --numstat > "$tmp/stat"',
  '[ -s "$tmp/diff" ] || { echo "the change is empty" >&2; exit 1; }',
  `mkdir -p "$(dirname "$dest")"; printf '*\\n' > ${ISSUES_DIR}/.gitignore; rm -f "$dest"; cat "$tmp/diff" > "$dest"; chmod a-w "$dest"`,
  'echo "lines=$(wc -l < "$dest" | tr -d " ")"; echo "files=$(wc -l < "$tmp/stat" | tr -d " ")"',
  // Binary files, and files an attribute keeps out of diffs: Git names them and shows no content.
  `awk -F '\\t' '$1 == "-" { n += 1; if (n <= ${MAX_OPAQUE}) print "opaque-file=" $3 } END { print "opaque=" n + 0 }' "$tmp/stat"`,
].join("\n");

/** Writes the diff of `base` against `commit`, or against the worktree when there is none, to a file named after `id`. */
export function changeDiffCommand(args: { id: string; base: string; commit?: string }): EnvironmentCommand {
  const dest = `${REVIEW_DIR}/change-${args.id.replace(/[^A-Za-z0-9]/g, "").slice(0, 16)}.diff`;
  return { id: CHANGE_DIFF, argv: ["sh", "-c", SCRIPT, CHANGE_DIFF, dest, args.base, args.commit ?? "-"] };
}

/** The written diff: its file, its size, and the changed files it shows no content for. */
export interface ChangeDiff {
  path: string;
  lines: number;
  files: number;
  opaque: string[];
  opaqueTotal: number;
}

/** What a `changeDiffCommand` run wrote, or why the diff is not available. */
export function writtenDiff(run: CommandRun): { diff: ChangeDiff } | { problem: string } {
  if (!succeeded(run.command)) return { problem: run.command.stderrTail.trim().slice(-500) || `it exited ${run.command.exitCode ?? "on a signal"}` };
  const out = run.command.stdoutTail.split("\n");
  const number = (key: string): number | undefined => {
    const line = out.find((l) => l.startsWith(`${key}=`));
    return line !== undefined && /^\d+$/.test(line.slice(key.length + 1)) ? Number(line.slice(key.length + 1)) : undefined;
  };
  const [lines, files, opaqueTotal] = [number("lines"), number("files"), number("opaque")];
  if (lines === undefined || files === undefined || opaqueTotal === undefined) return { problem: "its output does not say what it wrote" };
  const opaque = out.filter((l) => l.startsWith("opaque-file=")).map((l) => l.slice("opaque-file=".length));
  return { diff: { path: run.command.argv[4] ?? "", lines, files, opaque, opaqueTotal } };
}

/** What a read-only session can do, as its permission policy has it. Codex reads files through its shell, so the words name the use, not a tool. */
export const READ_ONLY_TOOLS =
  "This session is read-only: read and search files with the tools you have for that. Do not run git, tests or any other program, do not start subagents and do not write files: the session refuses it.";

/** The lines that hand the diff over. `unreadable`: what the reader answers when a judgement needs content it cannot read. */
export function diffLines(diff: ChangeDiff, unreadable: string): string[] {
  const more = diff.opaqueTotal > diff.opaque.length ? `, and ${diff.opaqueTotal - diff.opaque.length} more` : "";
  return [
    `The exact change, as the controller produced it with Git: ${diff.path} (${diff.files} file(s), ${diff.lines} lines; additions, deletions and renames). Read all of it, in parts when it is long. What the change removed is visible only there; to cite a removed line, quote it from the diff.`,
    ...(diff.opaqueTotal > 0 ? [`The diff shows no content for ${diff.opaque.join(", ")}${more} (binary, or kept out of diffs by an attribute).`] : []),
    `When the diff, or a file a judgement needs, cannot be read whole, ${unreadable}; never assume what it holds.`,
  ];
}
