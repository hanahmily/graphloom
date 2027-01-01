// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Which workflow files a waiting run uses, and whether every version it may use passes the trust policy
 * (docs/design-pr-maintain.md §22). A waiting run keeps the files of the test merge GitHub made when its event came, whatever the base
 * branch holds now and however often it is started again. Pure: approve.ts does the reads, these judge them.
 */
import { MAX_WORKFLOW_DEPTH, MAX_WORKFLOW_FILES, judgeWorkflow, parseWorkflow, pullRequestTrigger, type ParsedWorkflow } from "./trust.js";
import type { YamlMap } from "./yaml.js";

export const WORKFLOWS_DIRECTORY = ".github/workflows";
/**
 * How far before a run's creation a version of the base may have landed and still be the one it uses: GitHub stamps the landing and the
 * run apart, and the test merge is made in between.
 */
export const VERSION_MARGIN_MS = 5 * 60_000;
/** Versions of `.github/` one approval reads besides the base's current one; more hold the pull request. */
export const MAX_VERSIONS = 6;

/** The workflow files of one commit: each file's text, or why it has none. */
export type WorkflowFiles = Map<string, { text: string | null; reason?: string }>;

/** A commit as `get-commit` returns it, with its workflow files (`undefined`: the directory was not read whole). */
export interface CommitRead {
  sha: string;
  parents: string[];
  parentCount: number;
  files: WorkflowFiles | undefined;
}

const text = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const object = (v: unknown): Record<string, unknown> | undefined => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

/** `get-commit`'s answer; undefined when it names no commit. */
export function commitOf(github: Record<string, unknown> | undefined): CommitRead | undefined {
  const item = object(github?.item);
  const sha = text(item?.sha);
  if (item?.found !== true || sha === undefined) return undefined;
  const directory = object(item.directory);
  const files: WorkflowFiles = new Map();
  for (const raw of Array.isArray(directory?.files) ? directory.files : []) {
    const f = object(raw);
    const path = text(f?.path);
    if (path !== undefined) files.set(path, { text: text(f?.text) ?? null, ...(text(f?.reason) !== undefined ? { reason: text(f?.reason)! } : {}) });
  }
  return {
    sha,
    parents: Array.isArray(item.parents) ? item.parents.filter((p): p is string => typeof p === "string") : [],
    parentCount: typeof item.parentCount === "number" ? item.parentCount : -1,
    files: directory?.complete === true && directory.path === WORKFLOWS_DIRECTORY ? files : undefined,
  };
}

export type Judgement = { ok: true; scripts: string[]; localActions: string[] } | { ok: false; /** A file could not be read, which says nothing of what it holds. */ unread: boolean; reason: string };

/**
 * The trusted workflows `start` and the reusable workflows of this repository they call, as one commit has them, breadth first. Every
 * file is parsed (and its calls followed) before any is judged, since a reusable workflow's `runs-on` may take its value from the inputs
 * every caller passes; a trusted workflow run by its own event is judged with no inputs. `where` names the commit in a reason.
 */
export function judgeVersion(start: readonly string[], files: WorkflowFiles, where: string): Judgement {
  const no = (reason: string, unread = false): Judgement => ({ ok: false, unread, reason });
  if (start.length > MAX_WORKFLOW_FILES) return no(`the waiting runs use more than ${MAX_WORKFLOW_FILES} workflow files, which are not all read`);
  const queue = start.map((path) => ({ path, depth: 1 }));
  const seen = new Set(start);
  const parsed: Array<Extract<ParsedWorkflow, { ok: true }>> = [];
  for (let n = 0; n < queue.length; n += 1) {
    const { path, depth } = queue[n]!;
    const file = files.get(path);
    if (file === undefined) return no(`${path} is not a workflow file ${where} (not found), so where it runs is not provable`);
    if (file.text === null) return no(`${path} could not be read ${where} (${file.reason ?? "no text"}), so where it runs is not provable`, true);
    const reading = parseWorkflow(path, file.text);
    if (!reading.ok) return no(`${reading.reason} (${where})`);
    parsed.push(reading);
    for (const call of reading.calls) {
      // The depth bound holds on every call chain, also one reaching a file read already by a shorter chain.
      if (depth + 1 > MAX_WORKFLOW_DEPTH) return no(`${path} calls ${call.path}, nested deeper than ${MAX_WORKFLOW_DEPTH} levels, which is not followed`);
      if (seen.has(call.path)) continue;
      if (seen.size >= MAX_WORKFLOW_FILES) return no(`the trusted workflows call more than ${MAX_WORKFLOW_FILES} workflow files, which are not all read`);
      seen.add(call.path);
      queue.push({ path: call.path, depth: depth + 1 });
    }
  }
  const scripts: string[] = [];
  const localActions: string[] = [];
  for (const wf of parsed) {
    const callers: YamlMap[] = parsed.flatMap((caller) => caller.calls.filter((c) => c.path === wf.path).map((c) => c.with));
    if (start.includes(wf.path)) callers.push(Object.create(null) as YamlMap);
    const judged = judgeWorkflow(wf, callers);
    if (!judged.ok) return no(`${judged.reason} (${where})`);
    scripts.push(...judged.scripts);
    localActions.push(...judged.localActions);
  }
  return { ok: true, scripts, localActions };
}

// ---------------------------------------------------------------------------
// Leftover waiting runs (§22.3)

const WORKFLOW_PATH = /^\.github\/workflows\/[^/]+\.ya?ml$/;
/** The events a leftover's run was made for: any other waits for reasons the base's triggers for pull requests say nothing of. */
const PULL_REQUEST_EVENTS = new Set(["pull_request", "pull_request_target"]);

/** A workflow file as the base has it now: its text (null: not readable), or that it is not there. Undefined when it was not read. */
export type BaseWorkflow = { found: boolean; text: string | null } | undefined;

/** The base's file of a commit whose workflow directory was read whole. */
export const baseWorkflow = (files: WorkflowFiles | undefined, path: string): BaseWorkflow => (files === undefined ? undefined : { found: files.has(path), text: files.get(path)?.text ?? null });

/**
 * Whether a waiting run is left over from a workflow the base no longer runs for pull requests: its file is gone from the base, or has
 * neither a `pull_request` nor a `pull_request_target` trigger. Nobody will approve such a run, and nothing it would say is asked for.
 * Anything not known (the run's workflow, the file, its triggers) is no leftover.
 */
export function leftover(run: { event?: unknown; path?: unknown } | null | undefined, base: (path: string) => BaseWorkflow): boolean {
  if (typeof run?.path !== "string" || !WORKFLOW_PATH.test(run.path) || typeof run.event !== "string" || !PULL_REQUEST_EVENTS.has(run.event)) return false;
  const file = base(run.path);
  if (file === undefined) return false;
  return !file.found || (file.text !== null && pullRequestTrigger(file.text) === "no");
}

// ---------------------------------------------------------------------------
// The versions a run without a named merge commit may use (§22.1)

/** A version of the base branch, as `list-branch-versions` lists them (newest first, the last the one in force when the list starts). */
export interface BranchVersion {
  commit: string;
  landedAt: number | undefined;
  type: string | undefined;
  /** The object at `.github`; null when there is none. */
  github: string | null;
}

export type BranchVersions = { ok: true; items: BranchVersion[] } | { ok: false; reason: string };

/** `list-branch-versions`' answer for `.github`, only when it is whole. */
export function versionsOf(github: Record<string, unknown> | undefined): BranchVersions {
  if (!Array.isArray(github?.items)) return { ok: false, reason: "no items" };
  const page = object(github.page);
  if (page?.complete !== true) return { ok: false, reason: `the list is not complete${Array.isArray(page?.problems) ? `: ${page.problems.slice(0, 3).map(String).join("; ")}` : ""}` };
  const items: BranchVersion[] = [];
  for (const raw of github.items) {
    const v = object(raw);
    const commit = text(v?.commit);
    if (commit === undefined || (v!.pathSha !== null && typeof v!.pathSha !== "string")) return { ok: false, reason: "a version names no commit or no .github" };
    const landed = Date.parse(text(v!.landedAt) ?? "");
    items.push({ commit, landedAt: Number.isNaN(landed) ? undefined : landed, type: text(v!.type), github: v!.pathSha as string | null });
  }
  if (items.length === 0) return { ok: false, reason: "the list is empty" };
  // Only the version in force when the list starts may have no landing time.
  if (items.slice(0, -1).some((v) => v.landedAt === undefined)) return { ok: false, reason: "a version has no landing time" };
  // Each version holds the ones before it, except after a force push.
  if (items.slice(0, -1).some((v) => v.type === "force_push")) return { ok: false, reason: "the branch was force-pushed since" };
  return { ok: true, items };
}

/** Where in `items` the version in force `VERSION_MARGIN_MS` before `created` is: the oldest the run may use. */
export function inForceAt(items: readonly BranchVersion[], created: number): number {
  const at = items.findIndex((v) => v.landedAt !== undefined && v.landedAt <= created - VERSION_MARGIN_MS);
  return at < 0 ? items.length - 1 : at;
}

/** A `.github` some waiting runs may use: a commit that has it, and those runs' workflow files. */
export interface Candidate {
  commit: string;
  landedAt: number | undefined;
  paths: string[];
}

/**
 * The distinct `.github` versions besides the base's current one (`current`) that the runs may use: for each run, the base from the
 * version in force at its creation (less the margin) on. `from`: where the newest version the head itself holds is; older ones are no run's, since
 * merging a base the head holds already gives the head's own files.
 */
export function candidates(items: readonly BranchVersion[], runs: ReadonlyArray<{ path: string; created: number }>, current: string | null | undefined, from = items.length - 1): Candidate[] {
  const out = new Map<string | null, { commit: string; landedAt: number | undefined; paths: Set<string> }>();
  for (const run of runs) {
    for (const v of items.slice(0, Math.min(inForceAt(items, run.created), from) + 1)) {
      if (v.github === current) continue;
      const known = out.get(v.github);
      if (known === undefined) out.set(v.github, { commit: v.commit, landedAt: v.landedAt, paths: new Set([run.path]) });
      else known.paths.add(run.path);
    }
  }
  return [...out.values()].map((c) => ({ commit: c.commit, landedAt: c.landedAt, paths: [...c.paths].sort() }));
}

// ---------------------------------------------------------------------------
// The same change, exactly (§22.2)

/**
 * Whether two `compare-commits` answers say the same change, byte for byte: the same files with the same status and previous path, and the
 * same patch (its context lines too; only where its hunks start may differ) and the same modes before and after, which no patch shows. A file GitHub gives no patch for counts by its new blob and its
 * line counts. Unlike re-approval's comparison (reapprove.ts), no whitespace and no changelog is set aside.
 */
export function exactlySame(before: readonly unknown[], after: readonly unknown[]): { same: true } | { same: false; reason: string } {
  const index = (items: readonly unknown[]): Map<string, string | undefined> | undefined => {
    const out = new Map<string, string | undefined>();
    for (const raw of items) {
      const f = object(raw);
      const path = text(f?.path);
      if (path === undefined) return undefined;
      // An added file had no mode before, a removed one has none after.
      const was = f!.status === "added" ? "" : text(f!.previousMode);
      const is = f!.status === "removed" ? "" : text(f!.mode);
      const content = was === undefined || is === undefined ? undefined : typeof f!.exactPatchId === "string" ? `patch:${f!.exactPatchId}` : typeof f!.blobSha === "string" && typeof f!.additions === "number" && typeof f!.deletions === "number" ? `blob:${f!.blobSha}:${f!.additions}:${f!.deletions}` : undefined;
      out.set(path, content === undefined ? undefined : `${String(f!.status)}|${String(f!.previousPath)}|${was}>${is}|${content}`);
    }
    return out;
  };
  const a = index(before);
  const b = index(after);
  const unreadable = a === undefined || b === undefined ? ["a file"] : [...a, ...b].filter(([, k]) => k === undefined).map(([p]) => p);
  if (unreadable.length > 0) return { same: false, reason: `the diff of ${unreadable[0]} cannot be told apart` };
  const differing = [...new Set([...a!.keys(), ...b!.keys()])].filter((p) => a!.get(p) !== b!.get(p));
  return differing.length === 0 ? { same: true } : { same: false, reason: `it differs in ${differing.slice(0, 3).join(", ")}${differing.length > 3 ? ` and ${differing.length - 3} more` : ""}` };
}
