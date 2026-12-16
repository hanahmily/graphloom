// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The approval trust policy's checks on workflow files and on the diff (docs/design-pr-maintain.md §13.7, conditions 3
 * and 4). Pure: the graph reads the files and the diff, these judge them, and the first failure is named.
 *
 * Condition 3, "provably on GitHub-hosted runners", as code: the workflow file (read from the base branch) parses
 * (yaml.ts refuses what it does not read), has jobs, and every job either runs on a literal GitHub-hosted label
 * (`HOSTED_LABEL`) or calls a reusable workflow of this repository (`./.github/workflows/<file>`), which is read and
 * judged the same way. An expression (a matrix value included) is not provable; `self-hosted`, any other label, a runner
 * group and a reusable workflow from another repository fail.
 */
import { globToRegExp } from "./kit/metrics/generated.js";
import { isMap, parseYaml, YamlError, type YamlValue } from "./yaml.js";

/**
 * The GitHub-hosted runner labels the policy accepts, case-insensitively: `ubuntu-latest`, `ubuntu-NN.NN` and their
 * `-arm` variants; `windows-latest`, `windows-NNNN` and `windows-11-arm`; `macos-latest`, `macos-NN` and their `-large`,
 * `-xlarge` and `-intel` variants. Any other label, larger runners an organization names itself included, is not
 * provably GitHub-hosted.
 */
export const HOSTED_LABEL = /^(?:ubuntu-(?:latest|\d{2}\.\d{2})(?:-arm)?|windows-(?:latest|\d{4})|windows-11-arm|macos-(?:latest|\d{2})(?:-(?:large|xlarge|intel))?)$/i;
/** How deep reusable workflows are followed: the trusted workflow is level 1; one nested deeper is not provable. */
export const MAX_WORKFLOW_DEPTH = 4;
/** Workflow files one approval reads in all (the trusted ones and the reusable ones they call). */
export const MAX_WORKFLOW_FILES = 32;

/** A reusable workflow of this repository, as a job's `uses:` names it. */
const LOCAL_WORKFLOW = /^\.\/(\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml)$/;

export type WorkflowReading =
  | {
      ok: true;
      /** Reusable workflows of this repository its jobs call (repository-relative paths). */
      calls: string[];
      /** Its steps' `run:` scripts. */
      scripts: string[];
      /** Local actions its steps use (`uses: ./path`), as normalized repository-relative directories ("" is the root). */
      localActions: string[];
    }
  | { ok: false; reason: string };

const isExpression = (s: string): boolean => s.includes("${{");

/** Why a job's `runs-on` is not provably GitHub-hosted; undefined when it is. */
export function runnerProblem(value: YamlValue | undefined): string | undefined {
  const label = (v: YamlValue): string | undefined => {
    if (typeof v !== "string") return `a runs-on entry that is not a label is not provable`;
    if (isExpression(v)) return `runs-on ${JSON.stringify(v)} is an expression, so where it runs is not provable`;
    if (v.trim().toLowerCase() === "self-hosted") return "it runs on a self-hosted runner";
    if (!HOSTED_LABEL.test(v.trim())) return `runs-on ${JSON.stringify(v)} is not a GitHub-hosted runner label`;
    return undefined;
  };
  if (value === undefined || value === null) return "it names no runs-on";
  if (typeof value === "string") return label(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return "its runs-on is an empty list";
    for (const v of value) {
      const problem = label(v);
      if (problem !== undefined) return problem;
    }
    return undefined;
  }
  if (Object.prototype.hasOwnProperty.call(value, "group")) return "it runs on a runner group";
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== "labels") return `its runs-on mapping (${keys.join(", ")}) is not provable`;
  return runnerProblem(value.labels ?? null);
}

/** One workflow file, judged: what it calls and runs, or the first reason it is not provably on GitHub-hosted runners. */
export function readWorkflow(path: string, text: string): WorkflowReading {
  let doc: YamlValue;
  try {
    doc = parseYaml(text);
  } catch (err) {
    if (err instanceof YamlError) return { ok: false, reason: `${path} cannot be read (${err.message}), so where its jobs run is not provable` };
    throw err;
  }
  if (!isMap(doc) || !isMap(doc.jobs) || Object.keys(doc.jobs).length === 0) return { ok: false, reason: `${path} has no jobs mapping, so where its jobs run is not provable` };
  const calls: string[] = [];
  const scripts: string[] = [];
  const localActions: string[] = [];
  for (const [id, job] of Object.entries(doc.jobs)) {
    if (!isMap(job)) return { ok: false, reason: `${path} job ${id} is not a mapping, so where it runs is not provable` };
    if (job.uses !== undefined) {
      if (typeof job.uses !== "string") return { ok: false, reason: `${path} job ${id} has a uses: that is not a string` };
      const local = LOCAL_WORKFLOW.exec(job.uses.trim());
      if (local !== null) calls.push(local[1]!);
      else if (isExpression(job.uses)) return { ok: false, reason: `${path} job ${id} calls a reusable workflow named by an expression (${job.uses}), so it is not provable` };
      else return { ok: false, reason: `${path} job ${id} calls the reusable workflow ${job.uses}, which is not a workflow of this repository` };
      if (job["runs-on"] !== undefined) return { ok: false, reason: `${path} job ${id} has both uses: and runs-on:, which is not provable` };
      continue;
    }
    const problem = runnerProblem(job["runs-on"]);
    if (problem !== undefined) return { ok: false, reason: `${path} job ${id}: ${problem}` };
    if (job.steps !== undefined && job.steps !== null) {
      if (!Array.isArray(job.steps)) return { ok: false, reason: `${path} job ${id} has steps that are not a list` };
      for (const step of job.steps) {
        if (!isMap(step)) continue;
        if (typeof step.run === "string") scripts.push(step.run);
        if (typeof step.uses === "string" && step.uses.trim().startsWith("./")) {
          const dir = repositoryPath(step.uses.trim());
          if (dir === undefined) return { ok: false, reason: `${path} job ${id} uses the local action ${step.uses.trim()}, which leaves the repository` };
          localActions.push(dir);
        }
      }
    }
  }
  return { ok: true, calls, scripts, localActions };
}

/** A `./…` path, normalized (`.` and `..` resolved, no trailing `/`); "" is the repository's root; undefined when it leaves it. */
export function repositoryPath(relative: string): string | undefined {
  const out: string[] = [];
  for (const part of relative.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length === 0) return undefined;
      out.pop();
    } else out.push(part);
  }
  return out.join("/");
}

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether `path` matches a protected path: the path itself or anything under it, or a glob (`*`, `**`). */
export function underPath(path: string, protectedPath: string): boolean {
  const p = protectedPath.replace(/^\.\//, "").replace(/\/+$/, "");
  if (p === "") return false;
  if (p.includes("*")) return globToRegExp(p).test(path);
  return path === p || path.startsWith(`${p}/`);
}

/**
 * Condition 4: why the diff may change what the trusted workflows run, or undefined. A changed path (a rename by both
 * paths) under `.github/`, under one of the profile's protected paths, inside a local action the workflows use, or named
 * verbatim in one of their `run:` scripts (`./path` too) fails.
 */
export function diffProblem(paths: readonly string[], protectedPaths: readonly string[], scripts: readonly string[], localActions: readonly string[]): string | undefined {
  for (const path of paths) {
    if (path === ".github" || path.startsWith(".github/")) return `it changes ${path}, under .github/`;
    const pp = protectedPaths.find((p) => underPath(path, p));
    if (pp !== undefined) return `it changes ${path}, under the protected path ${pp}`;
    // A local action at the repository's root ("") holds every file.
    const action = localActions.find((a) => a === "" || path === a || path.startsWith(`${a}/`));
    if (action !== undefined) return `it changes ${path}, in the local action ./${action} a trusted workflow uses`;
    const named = new RegExp(`(^|[^A-Za-z0-9_./-])(\\./)?${escape(path)}($|[^A-Za-z0-9_./-])`);
    if (scripts.some((s) => named.test(s))) return `it changes ${path}, which a trusted workflow's run: script names`;
  }
  return undefined;
}
