// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { RUNS_PER_PAGE } from "./constants.js";

export const SECTION = "ci-failure-scan";
/** The failure kinds a reproduction command may be declared for: never `infra`, which is not the repository's to fix. */
export type ReproKind = "test" | "timeout" | "build" | "lint" | "generate";
export const REPRO_KINDS: readonly ReproKind[] = ["test", "timeout", "build", "lint", "generate"];
export type WorkflowKind = "pull_request" | "base" | "scheduled" | "flaky";
export const WORKFLOW_KINDS: readonly WorkflowKind[] = ["pull_request", "base", "scheduled", "flaky"];

export interface Workflow {
  /** `.github/workflows/<file>.yml`. */
  path: string;
  kind: WorkflowKind;
  /**
   * The base branches. A base workflow: the branches whose runs are read (one listing each, default main). A pull request workflow
   * that also runs on push: the branches whose pushes count as base failures (none given: main, or the base workflows' branches).
   */
  branches: string[];
}

/**
 * The plugin's part of a profile set (`graphs["ci-failure-scan"]`, design §8), checked and with its defaults applied. The
 * sections a later phase builds (analyze, covered, fix, deliver, a published report) are accepted in their off state and
 * refused when they ask for what this version does not have: a profile that enables them fails `graphloom check`, not a run.
 */
export interface Profile {
  /** The set's `name`, or the project. */
  name: string;
  project: string;
  owner: string;
  repo: string;
  scan: {
    workflows: Workflow[];
    /** Run conclusions that count as a failure; `startup_failure` is read as an infra failure with no job. */
    conclusions: string[];
    window: { maxWindows: number; settleMinutes: number };
    createdMarginHours: number;
    maxRuns: number;
    maxJobs: number;
  };
  refresh: { maxRuns: number; maxAgeHours: number };
  extract: { maxBytesPerJob: number };
  cluster: { crossPullThreshold: number; similarity: number };
  ledger: { retainDays: number };
  /** The daily page of summaries in the pr-reports repository (design §4, phase 2): off by default. */
  analyze: {
    enabled: boolean;
    minFailures: number;
    minRuns: number;
    /**
     * Which clusters are eligible: `recurring` (the default) the repository's consistent or flaky clusters; `any` also a cluster of
     * class unknown (a single failure) and a pull request author's cluster (design §3.5, 0.7.0); then `minFailures` and `minRuns` default
     * to 1 (not 3 and 2) so that a profile that only sets the scope analyses a failure seen once. Infra is never analysed.
     */
    scope: "recurring" | "any";
    horizonDays: number;
    maxPerRun: number;
    maxPerDay: number;
    flaky: boolean;
    /** A cluster analysed within this many days is claimed: it is not analysed again until the claim ages out. */
    cooldownDays: number;
    harness: string;
    model: string | null;
    effort: string | null;
    timeoutMs: number | null;
  };
  /** Already covered? (design §6): the bounds of the pull request reads and the day counts. */
  covered: { maxPulls: number; maxPullReads: number; staleDays: number; cooldownDays: number };
  /** Fix, Review and Deliver (design §3.6, §5): off by default; the checks are the repository's own commands the graph runs itself. */
  fix: {
    enabled: boolean;
    maxPerDay: number;
    maxInFlight: number;
    maxOpenPulls: number;
    cooldownDays: number;
    flakyReproRuns: number;
    /**
     * Which causes Fix may act on (design §3.7, 0.8.0): `established` (the default: a consistent failure whose cause Analyze established),
     * `reproduced` (also a repository test failure the graph reproduced itself by repeating the test at the base, whatever the analysis
     * said), `likely` (also a `likely` cause that did not reproduce, proved by a regression test that fails at the base).
     */
    scope: "established" | "reproduced" | "likely";
    repro: {
      /** The argv template of one run, by the kind of the failure; `{test}` and `{package}` are filled in by the graph. */
      commands: Partial<Record<ReproKind, string[]>>;
      /** The wall clock of one run of the command. */
      runTimeoutMs: number;
      /** The change is proved with this many times `flakyReproRuns` runs, none of which may fail. */
      verifyFactor: number;
      /** Reproductions started a UTC day (a reproduction that fails to reproduce does not use a fix's slot). */
      maxPerDay: number;
    };
    checks: Array<{ id: string; argv: string[]; timeoutMs: number }>;
    harness: string;
    model: string | null;
    effort: string | null;
    timeoutMs: number | null;
  };
  /** Delivery (design §5.1): `branch` leaves a local branch; `draft-pr` also pushes it to `pushRepo` and opens a draft pull request into `baseBranch`. */
  deliver: { mode: "branch" | "draft-pr"; pushRepo: string | null; baseBranch: string | null };
  report: { publish: boolean; repo: string | null; branch: string | null; keep: number; pagesBaseUrl: string | null };
}

export class ProfileError extends Error {
  constructor(message: string) {
    super(`ci-failure-scan profile: ${message}`);
    this.name = "ProfileError";
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

function need(ok: boolean, message: string): asserts ok {
  if (!ok) throw new ProfileError(message);
}

/** Unknown keys are refused: a misspelled setting must not silently leave a default in force. */
function section(parent: Record<string, unknown>, where: string, name: string, allowed: readonly string[]): Record<string, unknown> {
  const value = parent[name];
  if (value === undefined) return {};
  need(isObject(value), `${where}${name} must be an object`);
  for (const key of Object.keys(value)) need(allowed.includes(key), `${where}${name}.${key} is not a setting (settings: ${allowed.join(", ")})`);
  return value;
}

function integer(where: string, value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  need(typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max, `${where} must be a whole number from ${min} to ${max}`);
  return value;
}

const WORKFLOW_PATH = /^\.github\/workflows\/[A-Za-z0-9_.-]{1,100}\.ya?ml$/;
const BRANCH = /^[A-Za-z0-9_.\/-]{1,100}$/;
const CONCLUSION = /^[a-z_]{1,40}$/;
const PROJECT = /^([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})$/;

/** The sections of the design's profile shape that phases 2 to 6 build, with the keys each may carry. */
const LATER: Record<string, readonly string[]> = {
  deliver: ["mode", "pushRepo", "baseBranch", "branchPrefix", "allowReady"],
};
const SECTION_KEYS = ["ci", "extract", "cluster", "ledger", "loop", "report", "analyze", "covered", "fix", ...Object.keys(LATER)];
const ANALYZE_KEYS = ["enabled", "minFailures", "minRuns", "horizonDays", "maxPerRun", "maxPerDay", "flaky", "cooldownDays", "scope", "harness", "model", "effort", "timeoutMs"];
const FIX_KEYS = ["enabled", "maxPerDay", "maxInFlight", "maxOpenPulls", "cooldownDays", "flakyReproRuns", "scope", "repro", "checks", "harness", "model", "effort", "timeoutMs"];
const REPRO_KEYS = ["commands", "runTimeoutMs", "verifyFactor", "maxPerDay"];
const PLACEHOLDER = /\{([a-z]+)\}/g;
const COVERED_KEYS = ["maxPulls", "maxPullReads", "maxAgentJobs", "maxDiffBytes", "maxCommentBytes", "staleDays", "reproduce"];
const HARNESSES = ["claude-code", "codex", "pi"];

/**
 * The profile the task's config holds, checked, or a ProfileError naming the first problem. The config is a profile set:
 * the project's `project` (`owner/repo`) and, under `graphs["ci-failure-scan"]`, this graph's section. Other top-level keys
 * and other graphs' sections belong to their graphs and are not read. Deterministic.
 */
export function parseProfile(config: unknown): Profile {
  if (config === undefined) throw new ProfileError("the task names no profile: set config: to a profile JSON file in the task file");
  need(isObject(config), "the config must be a JSON object");
  need(typeof config.project === "string" && PROJECT.test(config.project), "project must be the repository as owner/name");
  const [, owner, repo] = PROJECT.exec(config.project)!;
  need(isObject(config.graphs) && isObject(config.graphs[SECTION]), `the profile has no graphs["${SECTION}"] section: add one (a profile set holds each graph's section)`);
  const graph = config.graphs[SECTION];
  for (const key of Object.keys(graph)) need(SECTION_KEYS.includes(key), `graphs["${SECTION}"].${key} is not a setting (settings: ${SECTION_KEYS.join(", ")})`);
  const where = `graphs["${SECTION}"].`;

  if (graph.loop !== undefined) {
    need(isObject(graph.loop) && Object.keys(graph.loop).length === 0, `${where}loop must be empty: the schedule is the loop file's`);
  }
  for (const [name, keys] of Object.entries(LATER)) {
    const later = section(graph, where, name, keys);
    if (name === "deliver") need(later.mode === undefined || later.mode === "branch" || later.mode === "draft-pr", `${where}deliver.mode "${String(later.mode)}" is not available: it is branch (the default) or draft-pr; a ready pull request is never opened by this graph`);
  }

  const ci = section(graph, where, "ci", ["scan", "refresh"]);
  const ciWhere = `${where}ci.`;
  const scan = section(ci, ciWhere, "scan", ["workflows", "conclusions", "window", "createdMarginHours", "maxRuns", "maxJobs"]);
  const refresh = section(ci, ciWhere, "refresh", ["maxRuns", "maxAgeHours"]);
  const scanWhere = `${ciWhere}scan.`;
  const window = section(scan, scanWhere, "window", ["maxWindows", "settleMinutes"]);

  need(Array.isArray(scan.workflows) && scan.workflows.length >= 1 && scan.workflows.length <= 12, `${scanWhere}workflows must list 1 to 12 workflows (profile data: read the repository's .github/workflows once)`);
  const workflows: Workflow[] = [];
  for (const [i, raw] of (scan.workflows as unknown[]).entries()) {
    const at = `${scanWhere}workflows[${i}]`;
    need(isObject(raw), `${at} must be an object { path, kind }`);
    for (const key of Object.keys(raw)) need(["path", "kind", "branches"].includes(key), `${at}.${key} is not a setting (settings: path, kind, branches)`);
    need(typeof raw.path === "string" && WORKFLOW_PATH.test(raw.path), `${at}.path must be .github/workflows/<file>.yml`);
    need(WORKFLOW_KINDS.includes(raw.kind as WorkflowKind), `${at}.kind must be one of ${WORKFLOW_KINDS.join(", ")}`);
    need(!workflows.some((w) => w.path === raw.path), `${at}.path ${raw.path} is listed twice`);
    if (raw.branches !== undefined) {
      need(raw.kind === "base" || raw.kind === "pull_request", `${at}.branches belongs to a base workflow, or a pull request workflow that also runs on push`);
      need(Array.isArray(raw.branches) && raw.branches.length >= 1 && raw.branches.length <= 4 && raw.branches.every((b) => typeof b === "string" && BRANCH.test(b)), `${at}.branches must list 1 to 4 branch names`);
    }
    workflows.push({ path: raw.path, kind: raw.kind as WorkflowKind, branches: raw.kind === "base" ? [...new Set((raw.branches as string[] | undefined) ?? ["main"])] : raw.kind === "pull_request" ? [...new Set((raw.branches as string[] | undefined) ?? [])] : [] });
  }
  if (scan.conclusions !== undefined) {
    need(Array.isArray(scan.conclusions) && scan.conclusions.length >= 1 && scan.conclusions.length <= 4 && scan.conclusions.every((c) => typeof c === "string" && CONCLUSION.test(c)), `${scanWhere}conclusions must list 1 to 4 conclusions such as failure, timed_out`);
    need(scan.conclusions.every((c) => ["failure", "timed_out", "startup_failure"].includes(c as string)), `${scanWhere}conclusions may name failure, timed_out and startup_failure: a cancelled, skipped or neutral run is not a failure`);
  }
  const conclusions = [...new Set((scan.conclusions as string[] | undefined) ?? ["failure", "timed_out", "startup_failure"])];

  const cluster = section(graph, where, "cluster", ["crossPullThreshold", "similarity"]);
  need(cluster.similarity === undefined || (typeof cluster.similarity === "number" && cluster.similarity > 0 && cluster.similarity <= 1), `${where}cluster.similarity must be a number above 0 and at most 1`);
  const extract = section(graph, where, "extract", ["maxBytesPerJob"]);
  const ledger = section(graph, where, "ledger", ["retainDays"]);
  const analyze = section(graph, where, "analyze", ANALYZE_KEYS);
  need(analyze.enabled === undefined || typeof analyze.enabled === "boolean", `${where}analyze.enabled must be true or false`);
  need(analyze.flaky === undefined || typeof analyze.flaky === "boolean", `${where}analyze.flaky must be true or false`);
  need(analyze.scope === undefined || analyze.scope === "recurring" || analyze.scope === "any", `${where}analyze.scope must be "recurring" or "any"`);
  need(analyze.harness === undefined || (typeof analyze.harness === "string" && HARNESSES.includes(analyze.harness)), `${where}analyze.harness must be one of ${HARNESSES.join(", ")}`);
  for (const key of ["model", "effort"]) need(analyze[key] === undefined || (typeof analyze[key] === "string" && /^[A-Za-z0-9._:\/-]{1,80}$/.test(analyze[key] as string)), `${where}analyze.${key} must be a model or effort name`);
  const horizonDays = integer(`${where}analyze.horizonDays`, analyze.horizonDays, 14, 1, 90);
  const retainDays = integer(`${where}ledger.retainDays`, ledger.retainDays, 14, 1, 90);
  need(analyze.enabled !== true || horizonDays <= retainDays, `${where}analyze.horizonDays (${horizonDays}) is more than ledger.retainDays (${retainDays}): the ledger keeps no longer history than that`);
  need(integer(`${where}analyze.maxPerDay`, analyze.maxPerDay, 3, 1, 20) * integer(`${where}analyze.cooldownDays`, analyze.cooldownDays, 7, 1, 90) <= 100, `${where}analyze.maxPerDay times analyze.cooldownDays is more than 100: the ledger read prints at most 100 active claims`);
  const covered = section(graph, where, "covered", COVERED_KEYS);
  need(covered.reproduce === undefined || covered.reproduce === null, `${where}covered.reproduce is not available in this version`);
  for (const key of ["maxAgentJobs", "maxDiffBytes", "maxCommentBytes"]) need(covered[key] === undefined, `${where}covered.${key} belongs to the agent step of Already covered?, which this version does not have`);
  const fixSection = section(graph, where, "fix", FIX_KEYS);
  need(fixSection.enabled === undefined || typeof fixSection.enabled === "boolean", `${where}fix.enabled must be true or false`);
  need(fixSection.enabled !== true || analyze.enabled === true, `${where}fix.enabled needs analyze.enabled: a fix starts from an established cause`);
  need(fixSection.harness === undefined || (typeof fixSection.harness === "string" && ["claude-code", "pi"].includes(fixSection.harness)), `${where}fix.harness must be claude-code or pi (the implementer writes files; codex cannot)`);
  for (const key of ["model", "effort"]) need(fixSection[key] === undefined || (typeof fixSection[key] === "string" && /^[A-Za-z0-9._:\/-]{1,80}$/.test(fixSection[key] as string)), `${where}fix.${key} must be a model or effort name`);
  const checks: Profile["fix"]["checks"] = [];
  if (fixSection.checks !== undefined) {
    need(Array.isArray(fixSection.checks) && fixSection.checks.length <= 4, `${where}fix.checks must list at most 4 checks`);
    for (const [i, raw] of (fixSection.checks as unknown[]).entries()) {
      const at = `${where}fix.checks[${i}]`;
      need(isObject(raw), `${at} must be { "id", "argv" }`);
      for (const key of Object.keys(raw)) need(["id", "argv", "timeoutMs"].includes(key), `${at}.${key} is not a setting (settings: id, argv, timeoutMs)`);
      need(typeof raw.id === "string" && /^[a-z0-9-]{1,30}$/.test(raw.id) && !checks.some((c) => c.id === raw.id), `${at}.id must be a unique lowercase name of up to 30 characters`);
      need(Array.isArray(raw.argv) && raw.argv.length >= 1 && raw.argv.length <= 20 && raw.argv.every((a) => typeof a === "string" && a.length >= 1 && a.length <= 300 && !/[\0\r\n]/.test(a)) && !(raw.argv[0] as string).startsWith("-"), `${at}.argv must be a program and up to 19 arguments`);
      checks.push({ id: raw.id as string, argv: raw.argv as string[], timeoutMs: integer(`${at}.timeoutMs`, raw.timeoutMs, 900_000, 10_000, 3_600_000) });
    }
  }
  need(fixSection.scope === undefined || fixSection.scope === "established" || fixSection.scope === "reproduced" || fixSection.scope === "likely", `${where}fix.scope must be "established", "reproduced" or "likely"`);
  const scope = (fixSection.scope as Profile["fix"]["scope"] | undefined) ?? "established";
  const repro = section(fixSection, `${where}fix.`, "repro", REPRO_KEYS);
  const reproCommands: Profile["fix"]["repro"]["commands"] = {};
  if (repro.commands !== undefined) {
    need(isObject(repro.commands), `${where}fix.repro.commands must be an object from a failure kind to an argv template`);
    for (const [kind, raw] of Object.entries(repro.commands)) {
      const at = `${where}fix.repro.commands.${kind}`;
      need((REPRO_KINDS as readonly string[]).includes(kind), `${at}: the kind must be one of ${REPRO_KINDS.join(", ")} (an infrastructure failure is never reproduced or fixed in the repository)`);
      need(Array.isArray(raw) && raw.length >= 1 && raw.length <= 24 && raw.every((a) => typeof a === "string" && a.length >= 1 && a.length <= 600 && !/[\0\r\n]/.test(a)) && !(raw[0] as string).startsWith("-"), `${at} must be a program and up to 23 arguments`);
      const holes = (raw as string[]).flatMap((a) => [...a.matchAll(PLACEHOLDER)].map((m) => m[1]!));
      need(holes.every((h) => h === "test" || h === "package"), `${at} may hold only the placeholders {test} and {package}`);
      need(holes.length === 0 || kind === "test" || kind === "timeout", `${at}: {test} and {package} belong to a test or timeout failure`);
      const args = raw as string[];
      need(!(args[0] === "go" && args[1] === "test") || args.some((a, i) => /^-{1,2}(?:test\.)?count=1$/.test(a) || (/^-{1,2}(?:test\.)?count$/.test(a) && args[i + 1] === "1")), `${at}: a go test template must hold -count=1: the graph repeats the command itself, and Go would serve the repeats from its test cache`);
      need(!args.some((a, i) => (/^-{1,2}(?:test\.)?count$/.test(a) && args[i + 1] !== "1") || /^-{1,2}(?:test\.)?count=(?!1$)/.test(a)), `${at}: the graph repeats the command itself; use -count=1 (no cache), not another -count`);
      reproCommands[kind as ReproKind] = raw as string[];
    }
  }
  need(scope === "established" || fixSection.enabled === true, `${where}fix.scope ${scope} needs fix.enabled`);
  need(scope === "established" || Object.keys(reproCommands).length > 0, `${where}fix.scope ${scope} needs fix.repro.commands: the graph reproduces a failure with a command the profile declares`);
  const flakyReproRuns = integer(`${where}fix.flakyReproRuns`, fixSection.flakyReproRuns, 20, 1, 200);
  const verifyFactor = integer(`${where}fix.repro.verifyFactor`, repro.verifyFactor, 3, 1, 10);
  const runTimeoutMs = integer(`${where}fix.repro.runTimeoutMs`, repro.runTimeoutMs, 300_000, 5_000, 3_600_000);
  need(scope === "established" || flakyReproRuns * verifyFactor <= 1000, `${where}fix.flakyReproRuns times fix.repro.verifyFactor is more than 1000 runs`);
  need(fixSection.enabled !== true || checks.length > 0, `${where}fix.checks must name at least one check when fix.enabled: the graph proves a fix with them`);
  const deliver = section(graph, where, "deliver", LATER["deliver"]!);
  need(deliver.allowReady === undefined || deliver.allowReady === false, `${where}deliver.allowReady must stay false: this graph opens a draft pull request at most`);
  need(deliver.branchPrefix === undefined || deliver.branchPrefix === "graphloom/ci-fix/", `${where}deliver.branchPrefix is graphloom/ci-fix/ and is not configurable`);
  const draft = deliver.mode === "draft-pr";
  need(!draft || fixSection.enabled === true, `${where}deliver.mode draft-pr needs fix.enabled: there is nothing to push otherwise`);
  need(deliver.pushRepo === undefined || (typeof deliver.pushRepo === "string" && PROJECT.test(deliver.pushRepo)), `${where}deliver.pushRepo must be the fork as owner/name`);
  need(!draft || typeof deliver.pushRepo === "string", `${where}deliver.pushRepo is required when deliver.mode is draft-pr`);
  need(!draft || (deliver.pushRepo as string).toLowerCase() !== (config.project as string).toLowerCase(), `${where}deliver.pushRepo is the project itself: the branch goes to a fork or a branch repository, never the upstream`);
  need(deliver.baseBranch === undefined || (typeof deliver.baseBranch === "string" && BRANCH.test(deliver.baseBranch)), `${where}deliver.baseBranch must be a branch name`);
  need(!draft || typeof deliver.baseBranch === "string", `${where}deliver.baseBranch is required when deliver.mode is draft-pr: the branch the task's repository ref checks out, which the pull request is opened into`);
  const scanned = workflows.flatMap((w) => w.branches);
  need(!draft || (scanned.length > 0 ? scanned : ["main"]).includes(deliver.baseBranch as string), `${where}deliver.baseBranch must be one of the scanned base branches (${(scanned.length > 0 ? scanned : ["main"]).join(", ")}): a fix is proved against a failure on that branch`);
  const report = section(graph, where, "report", ["publish", "repo", "branch", "keep", "pagesBaseUrl"]);
  need(report.publish === undefined || typeof report.publish === "boolean", `${where}report.publish must be true or false`);
  need(report.repo === undefined || (typeof report.repo === "string" && PROJECT.test(report.repo)), `${where}report.repo must be the pages repository as owner/name`);
  need(report.branch === undefined || (typeof report.branch === "string" && /^[A-Za-z0-9_.-]{1,100}$/.test(report.branch)), `${where}report.branch must be a branch name without a slash`);
  need(report.pagesBaseUrl === undefined || (typeof report.pagesBaseUrl === "string" && /^https:\/\/[A-Za-z0-9.-]+(\/[A-Za-z0-9._~-]+)*$/.test(report.pagesBaseUrl)), `${where}report.pagesBaseUrl must be an https URL without a trailing slash`);
  need(report.publish !== true || typeof report.repo === "string", `${where}report.repo is required when report.publish is true`);

  const maxRuns = integer(`${scanWhere}maxRuns`, scan.maxRuns, 300, 1, RUNS_PER_PAGE * 10);
  return {
    name: typeof config.name === "string" && config.name.trim() !== "" ? config.name.trim() : config.project,
    project: config.project,
    owner: owner!,
    repo: repo!,
    scan: {
      workflows,
      conclusions,
      window: { maxWindows: integer(`${scanWhere}window.maxWindows`, window.maxWindows, 3, 1, 24), settleMinutes: integer(`${scanWhere}window.settleMinutes`, window.settleMinutes, 5, 0, 59) },
      createdMarginHours: integer(`${scanWhere}createdMarginHours`, scan.createdMarginHours, 12, 1, 72),
      maxRuns,
      maxJobs: integer(`${scanWhere}maxJobs`, scan.maxJobs, 60, 1, 200),
    },
    refresh: { maxRuns: integer(`${ciWhere}refresh.maxRuns`, refresh.maxRuns, 20, 0, 100), maxAgeHours: integer(`${ciWhere}refresh.maxAgeHours`, refresh.maxAgeHours, 24, 1, 168) },
    extract: { maxBytesPerJob: integer(`${where}extract.maxBytesPerJob`, extract.maxBytesPerJob, 6000, 500, 12_000) },
    cluster: { crossPullThreshold: integer(`${where}cluster.crossPullThreshold`, cluster.crossPullThreshold, 3, 2, 50), similarity: (cluster.similarity as number | undefined) ?? 0.85 },
    ledger: { retainDays },
    covered: { maxPulls: integer(`${where}covered.maxPulls`, covered.maxPulls, 100, 1, 300), maxPullReads: integer(`${where}covered.maxPullReads`, covered.maxPullReads, 20, 0, 100), staleDays: integer(`${where}covered.staleDays`, covered.staleDays, 7, 1, 90), cooldownDays: integer(`${where}fix.cooldownDays`, fixSection.cooldownDays, 7, 1, 90) },
    fix: {
      enabled: fixSection.enabled === true,
      maxPerDay: integer(`${where}fix.maxPerDay`, fixSection.maxPerDay, 1, 1, 10),
      maxInFlight: integer(`${where}fix.maxInFlight`, fixSection.maxInFlight, 1, 1, 5),
      maxOpenPulls: integer(`${where}fix.maxOpenPulls`, fixSection.maxOpenPulls, 2, 1, 20),
      cooldownDays: integer(`${where}fix.cooldownDays`, fixSection.cooldownDays, 7, 1, 90),
      flakyReproRuns,
      scope,
      repro: { commands: reproCommands, runTimeoutMs, verifyFactor, maxPerDay: integer(`${where}fix.repro.maxPerDay`, repro.maxPerDay, 3, 1, 10) },
      checks,
      harness: (fixSection.harness as string | undefined) ?? "claude-code",
      model: (fixSection.model as string | undefined) ?? null,
      effort: (fixSection.effort as string | undefined) ?? null,
      timeoutMs: fixSection.timeoutMs === undefined ? null : integer(`${where}fix.timeoutMs`, fixSection.timeoutMs, 1_800_000, 60_000, 7_200_000),
    },
    analyze: {
      enabled: analyze.enabled === true,
      minFailures: integer(`${where}analyze.minFailures`, analyze.minFailures, analyze.scope === "any" ? 1 : 3, 1, 1000),
      minRuns: integer(`${where}analyze.minRuns`, analyze.minRuns, analyze.scope === "any" ? 1 : 2, 1, 1000),
      horizonDays,
      maxPerRun: integer(`${where}analyze.maxPerRun`, analyze.maxPerRun, 1, 1, 3),
      maxPerDay: integer(`${where}analyze.maxPerDay`, analyze.maxPerDay, 3, 1, 20),
      flaky: analyze.flaky !== false,
      scope: analyze.scope === "any" ? "any" : "recurring",
      cooldownDays: integer(`${where}analyze.cooldownDays`, analyze.cooldownDays, 7, 1, 90),
      harness: (analyze.harness as string | undefined) ?? "claude-code",
      model: (analyze.model as string | undefined) ?? null,
      effort: (analyze.effort as string | undefined) ?? null,
      timeoutMs: analyze.timeoutMs === undefined ? null : integer(`${where}analyze.timeoutMs`, analyze.timeoutMs, 600_000, 60_000, 3_600_000),
    },
    deliver: { mode: draft ? "draft-pr" : "branch", pushRepo: (deliver.pushRepo as string | undefined) ?? null, baseBranch: (deliver.baseBranch as string | undefined) ?? null },
    report: { publish: report.publish === true, repo: (report.repo as string | undefined) ?? null, branch: (report.branch as string | undefined) ?? null, keep: integer(`${where}report.keep`, report.keep, 10, 1, 10), pagesBaseUrl: (report.pagesBaseUrl as string | undefined) ?? null },
  };
}

/** Whether the config marks the profile as loopable: an (empty) `loop` in the graph's section. */
export function isLoopable(config: unknown): boolean {
  return isObject(config) && isObject(config.graphs) && isObject(config.graphs[SECTION]) && config.graphs[SECTION].loop !== undefined;
}
