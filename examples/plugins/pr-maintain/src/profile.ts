// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * pr-maintain's profile (docs/design-pr-maintain.md §5): the task's config is the issue-fix profile the pull request's
 * run used, or a profile set holding it. The issue-fix profile is read by issue-fix's own parser, shared through the
 * review kit (kit/fixprofile.ts), so the checks pr-maintain runs again are exactly the ones issue-fix declares; a set
 * may add pr-maintain's own settings under `graphs["pr-maintain"]`. Nothing here is read by the controller.
 */
import { parseProfile, ProfileError as FixProfileError, type Profile as FixProfile } from "./kit/fixprofile.js";

/** When a pull request needs its head brought up: `behind` (strict status checks), or only when it `conflicting` (a merge queue). */
export type MaintainWhen = "behind" | "conflicting";

/** Which open pull requests a loop keeps current (`graphs["pr-maintain"].loop`). */
export interface MaintainLoop {
  /** The login whose pull requests the loop keeps: the one the issue-fix runs' pull requests are opened as. */
  author: string;
  /** Only pull requests into this base branch. */
  base?: string;
  /** `any`: at least one of these labels (when non-empty); `none`: none of these. */
  labels?: { any?: string[]; none?: string[] };
  /** Only pull requests whose head branch starts with this, such as `fix/`. */
  headPrefix?: string;
  /** Keep draft pull requests too; default false. */
  drafts?: boolean;
}

export interface MaintainSection {
  when: MaintainWhen;
  loop?: MaintainLoop;
}

export interface Profile {
  /** The issue-fix profile, as issue-fix reads it. */
  fix: FixProfile;
  maintain: MaintainSection;
  /** The repository the pull requests are in: the issue-fix profile's `project`. */
  owner: string;
  repo: string;
}

export class ProfileError extends Error {
  constructor(message: string) {
    super(`pr-maintain profile: ${message}`);
    this.name = "ProfileError";
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const NAME = /^[A-Za-z0-9_.-]{1,100}$/;
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}(\[bot\])?$/;
/** A branch name git accepts as a plain name: no leading `-`, no `..`, no trailing `/` or `.lock`. */
export const isBranchName = (b: string): boolean => /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(b) && !b.includes("..") && !b.endsWith("/") && !b.endsWith(".lock") && !b.includes("//");

function need(ok: boolean, message: string): void {
  if (!ok) throw new ProfileError(message);
}

function onlyKeys(o: Record<string, unknown>, where: string, allowed: readonly string[]): void {
  for (const key of Object.keys(o)) need(allowed.includes(key), `${where}.${key} is not a field; the fields are ${allowed.join(", ")}`);
}

/** The task config's pr-maintain settings: a profile set's `graphs["pr-maintain"]`, or none (the defaults). */
function section(config: Record<string, unknown>): MaintainSection {
  const graphs = config.graphs;
  const raw = isObject(graphs) ? graphs["pr-maintain"] : undefined;
  if (raw === undefined) return { when: "behind" };
  need(isObject(raw), 'graphs["pr-maintain"] must be an object such as { "when": "behind", "loop": { "author": "<login>" } }');
  const s = raw as Record<string, unknown>;
  onlyKeys(s, 'graphs["pr-maintain"]', ["when", "loop"]);
  need(s.when === undefined || s.when === "behind" || s.when === "conflicting", 'graphs["pr-maintain"].when must be "behind" (strict status checks) or "conflicting" (a merge queue)');
  const out: MaintainSection = { when: (s.when as MaintainWhen | undefined) ?? "behind" };
  if (s.loop === undefined) return out;
  const where = 'graphs["pr-maintain"].loop';
  need(isObject(s.loop), `${where} must be an object such as { "author": "<login>" }`);
  const l = s.loop as Record<string, unknown>;
  onlyKeys(l, where, ["author", "base", "labels", "headPrefix", "drafts"]);
  need(typeof l.author === "string" && LOGIN.test(l.author), `${where}.author is required: the GitHub login the pull requests are opened as`);
  need(l.base === undefined || (typeof l.base === "string" && isBranchName(l.base)), `${where}.base must be a branch name`);
  need(l.headPrefix === undefined || (typeof l.headPrefix === "string" && l.headPrefix.length > 0 && l.headPrefix.length <= 100 && !/[\s~^:?*[\\]/.test(l.headPrefix)), `${where}.headPrefix must be the start of a branch name, such as fix/`);
  need(l.drafts === undefined || typeof l.drafts === "boolean", `${where}.drafts must be true or false`);
  const loop: MaintainLoop = { author: l.author as string };
  if (l.base !== undefined) loop.base = l.base as string;
  if (l.headPrefix !== undefined) loop.headPrefix = l.headPrefix as string;
  if (l.drafts !== undefined) loop.drafts = l.drafts as boolean;
  if (l.labels !== undefined) {
    need(isObject(l.labels), `${where}.labels must be { "any": [...], "none": [...] }`);
    const labels = l.labels as Record<string, unknown>;
    onlyKeys(labels, `${where}.labels`, ["any", "none"]);
    for (const key of ["any", "none"] as const) {
      const list = labels[key];
      need(list === undefined || (Array.isArray(list) && list.length <= 20 && list.every((x) => typeof x === "string" && x.trim() !== "" && x.length <= 100)), `${where}.labels.${key} must be a list of at most 20 label names`);
    }
    loop.labels = {
      ...(labels.any !== undefined ? { any: [...(labels.any as string[])] } : {}),
      ...(labels.none !== undefined ? { none: [...(labels.none as string[])] } : {}),
    };
  }
  out.loop = loop;
  return out;
}

/** The profile the task's config holds, checked, or a ProfileError naming the first problem (the issue-fix profile's own with its prefix). */
export function parseMaintainProfile(config: unknown): Profile {
  if (config === undefined) throw new ProfileError("the task names no profile: set config: to the issue-fix profile (or a profile set holding it) the pull request's run used");
  need(isObject(config), "the config must be a JSON object");
  let fix: FixProfile;
  try {
    fix = parseProfile(config);
  } catch (err) {
    if (err instanceof FixProfileError) throw new ProfileError(err.message);
    throw err;
  }
  const [owner, repo, ...rest] = fix.project.split("/");
  need(owner !== undefined && repo !== undefined && rest.length === 0 && NAME.test(owner) && NAME.test(repo), `the issue-fix profile's project ${JSON.stringify(fix.project)} must be "owner/name": the pull requests are in that repository`);
  return { fix, maintain: section(config as Record<string, unknown>), owner: owner!, repo: repo! };
}

/** The profile, or why the task cannot use it. */
export function loadProfile(config: unknown): { ok: true; value: Profile } | { ok: false; reason: string } {
  try {
    return { ok: true, value: parseMaintainProfile(config) };
  } catch (err) {
    if (err instanceof ProfileError) return { ok: false, reason: err.message };
    throw err;
  }
}
