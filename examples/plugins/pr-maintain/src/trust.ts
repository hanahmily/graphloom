// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The approval trust policy's checks on workflow files and on the diff (docs/design-pr-maintain.md §13.7, conditions 3
 * and 4). Pure: the graph reads the files and the diff, these judge them, and the first failure is named.
 *
 * Condition 3, "provably on GitHub-hosted runners", as code: the workflow file (read from the base branch) parses
 * (yaml.ts refuses what it does not read), has jobs, and every job either runs on a literal GitHub-hosted label
 * (`HOSTED_LABEL`) or calls a reusable workflow of this repository (`./.github/workflows/<file>`), which is read and
 * judged the same way. A `runs-on` that is exactly `${{ matrix.<path> }}` (optionally `|| '<label>'`) is resolved
 * against the job's fully literal matrix, every combination GitHub would produce; `${{ inputs.<name> }}` in a reusable
 * workflow against every caller's literal `with:`. Any other expression is not provable; `self-hosted`, any other
 * label, a runner group and a reusable workflow from another repository fail.
 */
import { globToRegExp } from "./kit/metrics/generated.js";
import { isMap, parseYaml, YamlError, type YamlMap, type YamlValue } from "./yaml.js";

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

/** A job's call of a reusable workflow of this repository, with the inputs it passes (`with:`). */
export interface WorkflowCall {
  job: string;
  path: string;
  with: YamlMap;
}

/** A workflow file parsed, with its calls: the first phase of judging it (the calls are followed before any is judged). */
export type ParsedWorkflow = { ok: true; path: string; jobs: YamlMap; calls: WorkflowCall[] } | { ok: false; reason: string };

const isExpression = (s: string): boolean => s.includes("${{");

/** Why one literal label is not provably GitHub-hosted; undefined when it is. */
function labelProblem(v: YamlValue | undefined): string | undefined {
  if (typeof v !== "string") return `a runs-on entry that is not a label is not provable`;
  if (isExpression(v)) return `runs-on ${JSON.stringify(v)} is an expression, so where it runs is not provable`;
  if (v.trim().toLowerCase() === "self-hosted") return "it runs on a self-hosted runner";
  if (!HOSTED_LABEL.test(v.trim())) return `runs-on ${JSON.stringify(v)} is not a GitHub-hosted runner label`;
  return undefined;
}

/** Why a job's literal `runs-on` is not provably GitHub-hosted; undefined when it is. An expression is not provable here. */
export function runnerProblem(value: YamlValue | undefined): string | undefined {
  if (value === undefined || value === null) return "it names no runs-on";
  if (typeof value === "string") return labelProblem(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return "its runs-on is an empty list";
    for (const v of value) {
      const problem = labelProblem(v);
      if (problem !== undefined) return problem;
    }
    return undefined;
  }
  if (Object.prototype.hasOwnProperty.call(value, "group")) return "it runs on a runner group";
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== "labels") return `its runs-on mapping (${keys.join(", ")}) is not provable`;
  return runnerProblem(value.labels ?? null);
}

/**
 * The one expression form a `runs-on` may take and still be resolved: exactly `${{ matrix.<path> }}` or
 * `${{ inputs.<name> }}`, optionally `|| '<literal>'`. Anything else (a function, another context, a comparison) is not.
 */
const RUNS_ON_EXPRESSION = /^\$\{\{\s*(matrix|inputs)((?:\.[A-Za-z0-9_-]+)+)\s*(?:\|\|\s*'([^']*)'\s*)?\}\}$/;
/** Matrix combinations resolved for one job, at most. */
export const MAX_MATRIX_COMBINATIONS = 256;

const deepEqual = (a: YamlValue | undefined, b: YamlValue | undefined): boolean => JSON.stringify(a) === JSON.stringify(b);
const literal = (v: YamlValue | undefined): boolean =>
  v === undefined || v === null ? true : typeof v === "string" ? !isExpression(v) : Array.isArray(v) ? v.every(literal) : Object.values(v).every(literal);
const at = (v: YamlValue | undefined, parts: readonly string[]): YamlValue | undefined => {
  let cur = v;
  for (const part of parts) {
    if (!isMap(cur) || !Object.prototype.hasOwnProperty.call(cur, part)) return undefined;
    cur = cur[part];
  }
  return cur;
};

/**
 * Every value `matrix.<parts>` takes in a job's literal matrix, as GitHub expands it: the product of its keys' lists,
 * less the `exclude` entries (which only remove), then each `include` entry added to every combination whose original
 * values it does not change, or as a combination of its own when it fits none (with no original keys, each entry is
 * one). `undefined` in the list: some combination lacks the value. Every include entry's own value is counted too, so a
 * subtlety of where an entry lands can only add values, never hide one. A matrix that is not fully literal (an
 * expression anywhere, `fromJSON(...)`) is not resolved.
 */
export function matrixValues(strategy: YamlValue | undefined, parts: readonly string[]): { ok: true; values: Array<YamlValue | undefined> } | { ok: false; reason: string } {
  const matrix = isMap(strategy) ? strategy.matrix : undefined;
  if (!isMap(matrix)) return { ok: false, reason: "its matrix is not a literal mapping" };
  if (!literal(matrix)) return { ok: false, reason: "its matrix is not fully literal (it holds an expression)" };
  const include = matrix.include ?? [];
  const exclude = matrix.exclude ?? [];
  if (!Array.isArray(include) || !include.every(isMap) || !Array.isArray(exclude) || !exclude.every(isMap)) return { ok: false, reason: "its matrix include or exclude is not a list of mappings" };
  const original = Object.keys(matrix).filter((k) => k !== "include" && k !== "exclude");
  let combos: YamlMap[] = [];
  if (original.length > 0) {
    combos = [Object.create(null) as YamlMap];
    for (const key of original) {
      const list = matrix[key];
      if (!Array.isArray(list) || list.length === 0) return { ok: false, reason: `its matrix key ${key} is not a literal list` };
      combos = combos.flatMap((c) => list.map((v) => ({ ...c, [key]: v }) as YamlMap));
      if (combos.length > MAX_MATRIX_COMBINATIONS) return { ok: false, reason: `its matrix has more than ${MAX_MATRIX_COMBINATIONS} combinations` };
    }
    combos = combos.filter((c) => !(exclude as YamlMap[]).some((e) => Object.keys(e).every((k) => deepEqual(c[k], e[k]))));
  }
  const base = combos.length;
  for (const entry of include as YamlMap[]) {
    let fitted = false;
    if (original.length > 0) {
      for (let i = 0; i < base; i += 1) {
        const c = combos[i]!;
        if (Object.keys(entry).filter((k) => original.includes(k)).every((k) => deepEqual(c[k], entry[k]))) {
          combos[i] = { ...c, ...entry } as YamlMap;
          fitted = true;
        }
      }
    }
    if (!fitted) combos.push({ ...entry } as YamlMap);
    if (combos.length > MAX_MATRIX_COMBINATIONS) return { ok: false, reason: `its matrix has more than ${MAX_MATRIX_COMBINATIONS} combinations` };
  }
  if (combos.length === 0) return { ok: false, reason: "its matrix has no combination" };
  const values: Array<YamlValue | undefined> = combos.map((c) => at(c, parts));
  for (const entry of include as YamlMap[]) {
    const v = at(entry, parts);
    if (v !== undefined) values.push(v);
  }
  return { ok: true, values };
}

/**
 * Why a job's `runs-on` is not provably GitHub-hosted, resolving a matrix or inputs expression where it can: every value
 * it can take (each matrix combination; each caller's literal `with:`, `callers` being every caller's inputs, `{}` for a
 * run of the workflow itself), or the `||` fallback where that value is missing or empty, must be an allowed label.
 */
export function runsOnProblem(job: YamlMap, callers: readonly YamlMap[]): string | undefined {
  const value = job["runs-on"];
  if (typeof value !== "string" || !isExpression(value)) return runnerProblem(value);
  const m = RUNS_ON_EXPRESSION.exec(value.trim());
  if (m === null) return `runs-on ${JSON.stringify(value)} is an expression GraphLoom does not resolve, so where it runs is not provable`;
  const [, context, path, fallback] = m as unknown as [string, "matrix" | "inputs", string, string | undefined];
  const parts = path.slice(1).split(".");
  if (fallback !== undefined) {
    const problem = labelProblem(fallback);
    if (problem !== undefined) return `the fallback of runs-on ${JSON.stringify(value)}: ${problem}`;
  }
  let values: Array<YamlValue | undefined>;
  if (context === "matrix") {
    const r = matrixValues(job.strategy, parts);
    if (!r.ok) return `runs-on ${JSON.stringify(value)} cannot be resolved: ${r.reason}, so where it runs is not provable`;
    values = r.values;
  } else {
    if (parts.length !== 1) return `runs-on ${JSON.stringify(value)} is not one input, so where it runs is not provable`;
    values = callers.map((c) => c[parts[0]!]);
    const passed = values.find((v) => v !== undefined && v !== null && !literal(v));
    if (passed !== undefined) return `runs-on ${JSON.stringify(value)}: a caller passes ${JSON.stringify(passed)}, an expression, so where it runs is not provable`;
  }
  for (const v of values) {
    const resolved = v === undefined || v === null || v === "" ? fallback : v;
    if (resolved === undefined) return `runs-on ${JSON.stringify(value)} has no value in some ${context === "matrix" ? "matrix combination" : "caller"} and no fallback, so where it runs is not provable`;
    const problem = labelProblem(resolved);
    if (problem !== undefined) return `runs-on ${JSON.stringify(value)} can be ${JSON.stringify(resolved)}: ${problem}`;
  }
  return undefined;
}

/** Phase one: parse a workflow file and its calls of reusable workflows (a call of another repository's fails here). */
export function parseWorkflow(path: string, text: string): ParsedWorkflow {
  let doc: YamlValue;
  try {
    doc = parseYaml(text);
  } catch (err) {
    if (err instanceof YamlError) return { ok: false, reason: `${path} cannot be read (${err.message}), so where its jobs run is not provable` };
    throw err;
  }
  if (!isMap(doc) || !isMap(doc.jobs) || Object.keys(doc.jobs).length === 0) return { ok: false, reason: `${path} has no jobs mapping, so where its jobs run is not provable` };
  const calls: WorkflowCall[] = [];
  for (const [id, job] of Object.entries(doc.jobs)) {
    if (!isMap(job)) return { ok: false, reason: `${path} job ${id} is not a mapping, so where it runs is not provable` };
    if (job.uses === undefined) continue;
    if (typeof job.uses !== "string") return { ok: false, reason: `${path} job ${id} has a uses: that is not a string` };
    const local = LOCAL_WORKFLOW.exec(job.uses.trim());
    if (local === null) {
      if (isExpression(job.uses)) return { ok: false, reason: `${path} job ${id} calls a reusable workflow named by an expression (${job.uses}), so it is not provable` };
      return { ok: false, reason: `${path} job ${id} calls the reusable workflow ${job.uses}, which is not a workflow of this repository` };
    }
    if (job["runs-on"] !== undefined) return { ok: false, reason: `${path} job ${id} has both uses: and runs-on:, which is not provable` };
    if (job.with !== undefined && job.with !== null && !isMap(job.with)) return { ok: false, reason: `${path} job ${id} passes a with: that is not a mapping` };
    calls.push({ job: id, path: local[1]!, with: isMap(job.with) ? job.with : (Object.create(null) as YamlMap) });
  }
  return { ok: true, path, jobs: doc.jobs, calls };
}

/** Phase two: judge every job's runner, with the inputs every caller passes; collect the scripts and local actions. */
export function judgeWorkflow(parsed: Extract<ParsedWorkflow, { ok: true }>, callers: readonly YamlMap[]): WorkflowReading {
  const { path } = parsed;
  const scripts: string[] = [];
  const localActions: string[] = [];
  for (const [id, job] of Object.entries(parsed.jobs) as Array<[string, YamlMap]>) {
    if (job.uses !== undefined) continue;
    const problem = runsOnProblem(job, callers);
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
  return { ok: true, calls: parsed.calls.map((c) => c.path), scripts, localActions };
}

const PULL_REQUEST_TRIGGERS = ["pull_request", "pull_request_target"];

/**
 * Whether a workflow file runs for a pull request (`pull_request` or `pull_request_target` in its `on:`, in the string, list or map form):
 * `no` only when its triggers were read and neither is among them; a file or an `on:` that cannot be read is `unknown`.
 */
export function pullRequestTrigger(text: string): "yes" | "no" | "unknown" {
  let on: YamlValue | undefined;
  try {
    const doc = parseYaml(text);
    on = isMap(doc) ? doc.on : undefined;
  } catch (err) {
    if (err instanceof YamlError) return "unknown";
    throw err;
  }
  const events = typeof on === "string" ? [on] : Array.isArray(on) ? on : isMap(on) ? Object.keys(on) : [];
  if (events.length === 0 || !events.every((e): e is string => typeof e === "string" && /^[A-Za-z_]+$/.test(e.trim()))) return "unknown";
  return events.some((e) => PULL_REQUEST_TRIGGERS.includes(e.trim().toLowerCase())) ? "yes" : "no";
}

/** One workflow file, both phases: what it calls and runs, or the first reason it is not provably on GitHub-hosted runners. */
export function readWorkflow(path: string, text: string, callers: readonly YamlMap[] = [Object.create(null) as YamlMap]): WorkflowReading {
  const parsed = parseWorkflow(path, text);
  return parsed.ok ? judgeWorkflow(parsed, callers) : parsed;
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
