// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The pull request's own diff, computed locally from Git objects (docs/design-pr-triage-loop.md §6.2). A review pins the commit it
 * started on. GitHub's file list of a pull request describes the head as it stands now, so when the head moved before Fetch read it
 * (a base merge by the maintainer's update loop, or an author's push) that list is not the pinned commit's change. Fetch then reads
 * the change from the objects it holds: the merge base of the pinned commit (the run's base) against the pinned commit, with the
 * same fields GitHub gives per file (path, previous path, status, counts and the hunks), and the same bound on a patch GitHub
 * itself applies: a patch that does not fit one command report is omitted, as GitHub omits a large one.
 *
 * Two kinds of command, both read-only Git on pinned objects: one manifest of the changed files, then one patch command per file in
 * batches. Nothing of the pull request runs.
 */
import type { EnvironmentCommand, EvidenceRecord } from "@graphloom/sdk";
import { commandRuns, reportText, succeeded } from "./evidence.js";
import { parsePatch } from "./patch.js";
import type { PullFile } from "./snapshot.js";

export const LOCAL_MANIFEST_ID = "local-files";
export const LOCAL_PATCH_ID = "local-patch";
/** Patch commands one job runs. */
export const LOCAL_BATCH = 16;

const GIT = ["-c", "core.hooksPath=/dev/null", "-c", "core.quotePath=false"];

/** Reads `git diff --raw` and `--numstat` of base..head and writes one JSON document to the report file (the stdout tail is only 8 KB): the files with their paths, status and counts. */
const MANIFEST = String.raw`const cp=require("child_process");const [base,head]=process.argv.slice(1);
const git=(a)=>cp.execFileSync("git",${JSON.stringify(GIT)}.concat(a),{encoding:"utf8",maxBuffer:256<<20});
const opts=["-z","-M","--no-ext-diff","--no-textconv"];
const raw=git(["diff","--raw","--no-abbrev"].concat(opts,[base,head])).split("\0");
const num=git(["diff","--numstat"].concat(opts,[base,head])).split("\0");
const files=[];let i=0;
while(i<raw.length&&raw[i]!==""){const st=raw[i].split(" ").pop()[0];i+=1;
let prev=null,p=raw[i];i+=1;if(st==="R"||st==="C"){prev=p;p=raw[i];i+=1}
files.push({path:p,previousPath:prev,status:st});}
let k=0,f=0;
while(f<files.length&&k<num.length&&num[k]!==""){const m=/^(\S+)\t(\S+)\t(.*)$/s.exec(num[k]);k+=1;if(!m)break;
const isRename=m[3]==="";if(isRename)k+=2;
files[f].additions=m[1]==="-"?0:Number(m[1]);files[f].deletions=m[2]==="-"?0:Number(m[2]);files[f].binary=m[1]==="-";f+=1;}
const doc=JSON.stringify({base,head,files});if(process.env.GRAPHLOOM_REPORT_FILE)require("fs").writeFileSync(process.env.GRAPHLOOM_REPORT_FILE,doc);else process.stdout.write(doc);`;

/** The manifest of the pull request's own diff: the merge base against the pinned commit. */
export const localManifestCommand = (base: string, head: string, node = process.execPath): EnvironmentCommand => ({ id: LOCAL_MANIFEST_ID, argv: [node, "-e", MANIFEST, base, head] });

const PATCH = 'set -eu; base="$1"; head="$2"; shift 2; git -c core.hooksPath=/dev/null -c core.quotePath=false diff --no-color --no-ext-diff --no-textconv -M -U3 "$base" "$head" -- "$@" | sed -n \'/^@@/,$p\' > "$GRAPHLOOM_REPORT_FILE"';

/** The patch of one file (its previous path too, so a rename shows as one) as GitHub gives it: the hunks, with no file header. */
export const localPatchCommand = (k: number, base: string, head: string, file: { path: string; previousPath: string | null }): EnvironmentCommand => ({
  id: `${LOCAL_PATCH_ID}-${k}`,
  argv: ["sh", "-c", PATCH, LOCAL_PATCH_ID, base, head, ...(file.previousPath !== null ? [file.previousPath] : []), file.path],
});

interface ManifestFile {
  path: string;
  previousPath: string | null;
  status: string;
  additions: number;
  deletions: number;
  binary: boolean;
}

const STATUS: Record<string, string> = { A: "added", D: "removed", M: "modified", R: "renamed", C: "copied", T: "changed" };

const sameArgv = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

export type LocalFiles =
  | { state: "run"; commands: EnvironmentCommand[]; why: string }
  | { state: "ready"; files: PullFile[]; refs: string[] }
  | { state: "failed"; reason: string; refs: string[] };

function manifestOf(text: string, base: string, head: string): ManifestFile[] | undefined {
  try {
    const v = JSON.parse(text) as { base?: unknown; head?: unknown; files?: unknown };
    if (v.base !== base || v.head !== head || !Array.isArray(v.files)) return undefined;
    const out: ManifestFile[] = [];
    for (const f of v.files as Array<Record<string, unknown>>) {
      if (typeof f.path !== "string" || typeof f.status !== "string") return undefined;
      out.push({ path: f.path, previousPath: typeof f.previousPath === "string" ? f.previousPath : null, status: STATUS[f.status] ?? "changed", additions: typeof f.additions === "number" ? f.additions : 0, deletions: typeof f.deletions === "number" ? f.deletions : 0, binary: f.binary === true });
    }
    return out;
  } catch {
    return undefined;
  }
}

/**
 * Where the local diff of `base..head` stands, from the evidence alone: the manifest, then each file's patch (a binary file has
 * none, as on GitHub). `maxFiles` bounds the work: a pull request past it is listed without patches, and the caller's hard cap
 * refuses it before anything reads them.
 */
export function localFiles(evidence: readonly EvidenceRecord[], base: string, head: string, maxFiles: number, node = process.execPath): LocalFiles {
  const manifest = localManifestCommand(base, head, node);
  const run = commandRuns(evidence, LOCAL_MANIFEST_ID).filter((r) => sameArgv(r.command.argv, manifest.argv)).at(-1);
  if (run === undefined) return { state: "run", commands: [manifest], why: `the head moved since the run started: read the pinned commit ${head.slice(0, 12)}'s own diff against its merge base ${base.slice(0, 12)} from the Git objects` };
  const refs = [run.record.ref];
  if (!succeeded(run.command)) return { state: "failed", reason: `reading the pinned commit's changed files failed: ${run.command.stderrTail.slice(-300)}`, refs };
  const report = reportText(run);
  const files = manifestOf(report.text, base, head);
  if (files === undefined || report.truncated) return { state: "failed", reason: "the pinned commit's changed files do not fit one read, or the read is not the manifest asked for", refs };
  const wide = files.length > maxFiles;
  const pending: EnvironmentCommand[] = [];
  const out: PullFile[] = [];
  files.forEach((f, k) => {
    const want = localPatchCommand(k, base, head, f);
    const base0 = { path: f.path, status: f.status, previousPath: f.previousPath, additions: f.additions, deletions: f.deletions };
    if (wide || f.binary) {
      out.push({ ...base0, patch: null, patchOmitted: !f.binary, parsed: parsePatch(null) });
      return;
    }
    const ran = commandRuns(evidence, want.id).filter((r) => sameArgv(r.command.argv, want.argv)).at(-1);
    if (ran === undefined) {
      pending.push(want);
      return;
    }
    refs.push(ran.record.ref);
    if (!succeeded(ran.command)) {
      out.push({ ...base0, patch: null, patchOmitted: true, parsed: parsePatch(null) });
      return;
    }
    const r = reportText(ran);
    const patch = r.text.trim() === "" ? null : r.text.replace(/\n$/, "");
    out.push({ ...base0, patch: r.truncated ? null : patch, patchOmitted: r.truncated, parsed: parsePatch(r.truncated ? null : patch) });
  });
  if (pending.length > 0) return { state: "run", commands: pending.slice(0, LOCAL_BATCH), why: `read the patches of the pinned commit's ${files.length} changed files (${pending.length} still to read)` };
  return { state: "ready", files: out, refs };
}
