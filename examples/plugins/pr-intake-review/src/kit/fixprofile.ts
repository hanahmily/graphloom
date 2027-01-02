// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The repository profile: everything repository-specific about fixing an
 * issue, as JSON data the task's `config:` file supplies. The controller
 * passes it opaquely; only this module reads it. Code that cannot be data
 * (the regression runners and their report parsers) is selected by name.
 * See docs/design-issue-fix-graph.md for the schema. It lives in the review kit because pr-maintain
 * reads the same profile for the checks it runs again (docs/design-pr-maintain.md).
 */
import { GRAPH_BUDGET_KEYS, MAX_GRAPH_TOOLCHAINS, MAX_JOB_TIMEOUT_MS, MAX_TEARDOWN_COMMANDS, MAX_TEARDOWN_TIMEOUT_MS, MAX_TIMEOUT_CONTINUATIONS, SUPERVISOR_HARNESSES, TOOLCHAIN_NAME, isToolchainDeclaration, type EnvironmentCommand, type EnvironmentDeclaration, type GraphBudgetDefaults, type SupervisorPreference } from "@graphloom/sdk";
import { DEFAULT_ARBITER, DEFAULT_MAX_RULINGS, FIX_COMMAND as COMMAND } from "./fixconstants.js";
import { describeSelection, runnerById, RUNNERS, testRunners, type RunnerEntry, type RunnerEntryData, type RunnerId, type TestRunners } from "./runners/index.js";
import { matchesGeneratedGlob } from "./metrics/generated.js";
import { EFFORTS, type RoleHarness, type RoleSettings } from "./profile.js";
import { mergeDocuments, parseProjectReview, profileFor, ProjectReviewError, type ProjectReview } from "./projectreview.js";

/**
 * Which requirement a profile command's result counts toward: `passes` and
 * `builds` are Fix's; `final-checks` and `bench-gates` are Review's, for a
 * `final` tier command: `final-checks` judged by its own success, `bench-gates`
 * by its success and the hard gates of the benchmark report it writes
 * (bench.ts).
 */
export type CommandRequirement = "passes" | "builds" | "final-checks" | "bench-gates";

/** The requirements a `final` tier command counts toward, and the only ones it may. */
export const FINAL_REQUIREMENTS: readonly CommandRequirement[] = ["final-checks", "bench-gates"];

/**
 * When a command runs among a candidate's checks. `cheap` commands run in the
 * first job beside GREEN; `full` commands (the default) run in a second job
 * only once every cheap command and GREEN passed on the same candidate;
 * `final` commands run once, in a checkout of the candidate, after code review
 * has converged and before delivery, and count toward a Review requirement
 * (`final-checks` or `bench-gates`), never Fix's.
 */
export type CommandTier = "cheap" | "full" | "final";

export interface ProfileCommand extends EnvironmentCommand {
  requirement: CommandRequirement;
  /** Default `full`. A profile declaring no `cheap` command runs every check in one job. */
  tier?: CommandTier;
  /**
   * For a `final` command, the pull request section its report summary goes
   * under, such as `Benchmark`. The report file may be JSON with a `summary`
   * (a line, or a list of lines) the graph copies there; the section says the
   * controller gated only on the command's exit status.
   */
  section?: string;
  /** The command as a requirement statement names it; default its argv joined by spaces. */
  label?: string;
  /** For a `passes` command, the clause the `passes` statement uses; default `<label> passes`. */
  statement?: string;
  /** The command as the pull request's test plan names it; default the label in backquotes. */
  summary?: string;
  /**
   * Repository-relative files or directories (a trailing `/**` is allowed) the
   * command regenerates and a failure tells the author to commit, such as the
   * license artifacts. The implementer's write scope always covers them, even
   * under a protected path.
   */
  writes?: string[];
  /**
   * For a `final` command: Git pathspec globs of the repository files its result
   * depends on (a leading `!` excludes). When every final command declares
   * them, a candidate whose inputs match an earlier candidate's passing run
   * reuses that pass instead of running again (docs/design-issue-fix-graph.md,
   * "Reusing a passed final check"). Unrelated to a prepare command's cache.
   */
  inputs?: string[];
  /**
   * For a `final` command: it keeps what it creates (a cluster) across review
   * rounds, told so by `GRAPHLOOM_KEEP_RESOURCES=1`; the profile's
   * `environment.teardown` removes it when the run ends.
   */
  keepResources?: boolean;
}

/** The only changelog rule so far: a new list entry inside the first `## ` section. */
export type ChangelogRule = "first-release-section-entry";

/**
 * A document the run reads once and hands to the planner, the implementer and
 * the code reviewers next to the issue. With `repo` it is read from GitHub
 * (`ref` defaults to that repository's default branch); without, it is a file
 * of the target repository, read from the run's worktree at the base commit.
 */
export interface ContextDocumentRef {
  /** `owner/name`; absent means a path in the target repository. */
  repo?: string;
  path: string;
  /** Branch, tag or commit, for a document from another repository. */
  ref?: string;
}

/** The `loop` section of a profile: which issues the `loopCandidates` hook lists. */
export interface LoopSelection {
  /** The login whose assigned issues the loop runs for. */
  assignee: string;
  /** Default `open`. */
  state?: "open" | "closed" | "all";
  /** `any`: the issue carries at least one of these labels (when non-empty); `none`: it carries none of these. */
  labels?: { any?: string[]; none?: string[] };
  /** Ignore issues created before this date (`YYYY-MM-DD`) or instant (`YYYY-MM-DDTHH:MM:SSZ`). */
  since?: string;
  /** Skip an issue that any open issue blocks (GitHub's "blocked by"); closed blockers do not count. Default off. */
  skipBlocked?: boolean;
  /** Skip an issue that has sub-issues (an umbrella); its sub-issues are candidates in their own right. Default off. */
  skipUmbrellas?: boolean;
  /**
   * `in-order`: only the earliest milestone (by due date, then number; undated ones last) that still has an open issue may
   * supply candidates, and issues with no milestone only when no milestone has an open issue. Default off.
   */
  milestones?: "in-order";
  /**
   * Start nothing while this many pull requests the loop delivered are open and awaiting review (a whole number >= 0; absent:
   * no limit). Counted in the delivery repository: open, not draft, authored by `assignee`, closing an issue of `issues`.
   */
  maxAwaitingReview?: number;
}

/** The profile JSON, as the task's config file holds it. */
export interface ProfileData {
  /** A short name for messages, such as `banyandb`. */
  name: string;
  /** The repository the code lives in, as agents are told, such as `apache/skywalking-banyandb`. */
  project: string;
  /**
   * Where the issues live; the request names one as `owner/repo#N`. `context`
   * lists documents the issue defers to (a design, a plan): the graph reads
   * them once, pins them as evidence and gives them to the planner, the
   * implementer and the code reviewers.
   */
  issues: { owner: string; repo: string; context?: ContextDocumentRef[] };
  /**
   * Which issues a loop may start runs for (docs/design-issue-fix-graph.md, "Looping"); absent means the profile
   * cannot be looped. The issue repository is `issues`.
   */
  loop?: LoopSelection;
  /** What the run's workspace needs, checked by the controller; must include an `ocr` check printing open-code-review's path. */
  environment: EnvironmentDeclaration;
  /**
   * The regression runners and how long one regression run may take: either
   * one built-in `runner` (with `testing.integration`, the legacy form), or
   * `runners`, an ordered list a test selects from by its file and its name.
   */
  regression: { runner?: RunnerId; runners?: RunnerEntryData[]; timeoutMs?: number };
  /** GREEN's further checks and the build checks, run in order in the committed candidate checkout. */
  commands: ProfileCommand[];
  /** Which changed paths are test files: RED applies only these to the base commit. */
  testPaths: { suffixes: string[]; directories?: string[] };
  /** Paths the implementer may not change unless its decision record names one with a reason. */
  protectedPaths: string[];
  /** The changelog the change must add an entry to; absent means no changelog requirement. */
  changelog?: { path: string; rule: ChangelogRule };
  planning: {
    /** The reach question: every caller and lifecycle path the fix changes. */
    reach: string;
    /** What `needsE2E` means for this repository, such as `the Kind end-to-end tests`. */
    e2e?: string;
    /**
     * Repository-specific guidance the planner and the implementer both get,
     * such as how to treat an issue that asks for a feature rather than
     * reporting a bug.
     */
    notes?: string[];
  };
  implementation: {
    /** The repository's coding conventions the implementer follows. */
    conventions: string;
    /** What the implementer is told the controller checks; generated from the commands when absent. */
    checks?: string;
    /**
     * Cheap commands (shell text, as the implementer would type them) it runs
     * before returning `ready`, besides the regression test, and reports in
     * its record's `selfChecks`. The graph runs its own checks and does not
     * trust the report.
     */
    selfCheck?: string[];
    /** How to fix a check that rewrote a tracked file, such as `make check reformats Go code; run make format`. */
    cleanCheckHint?: string;
  };
  review: {
    /** The language the extra review rule is written for, such as `Go`. */
    language: string;
    /** The change's test files, which open-code-review's preview may exclude, such as "Go test files (`_test.go`)". */
    testFiles: string;
    /** The extra rule: what the change breaks outside its diff. */
    rules: string[];
    /** How many times the graph itself sends a converging review failure back to Fix before the supervisor decides; default 4. */
    maxReentries?: number;
    /** The arbiter's model and reasoning effort, passed as the job's `harnessOptions`; default gpt-6-astra at high effort. `harnesses.arbiter`'s own win over them. */
    arbiter?: { model: string; effort?: string };
    /** Arbiter rulings per run before every further design conflict goes to the operator; 0 sends each to the operator; default 3. */
    maxRulings?: number;
    /**
     * The project's design principles file, which the arbiter reads beside the
     * context documents: a path in the target repository, read at the pinned
     * base, or with `ref` read from the repository `project` names at that ref.
     */
    principles?: { path: string; ref?: string };
  };
  pullRequest: {
    /** Lines after the title, such as the template's checklist. */
    checklist: string[];
    /** Closing lines; `{issue}` becomes the issue reference (not allowed with `reference`, which keeps the issue out of the text). */
    footer: string[];
    /**
     * How the commit and the pull request refer to the issue. Absent: they
     * say `Fixes <owner>/<repo>#N` and the heading names the issue. With
     * `{ "style": "implements", "subject": "the Measure QL" }` they say
     * "Implements the Measure QL <issue title>" and carry no reference to the
     * issue's repository at all, for an issue tracked somewhere private: the
     * footer may not use `{issue}`, and any mention of that repository the
     * agents wrote (a reference, a link, a context document's name) is
     * dropped from the commit message and the body.
     */
    reference?: { style: "implements"; subject: string };
    /** The test plan's line when the record says `needsE2E`. */
    e2eNote?: string;
    /**
     * The section of the body that says what the project's users notice, which the implementer writes: `heading` is its
     * heading text, as the project's release tooling looks for it (`Release note` renders `### Release note`). Absent:
     * no section. Independent of `changelog`, an entry in a file of the change.
     */
    releaseNote?: { heading: string };
  };
  /**
   * Harnesses for each role, each a harness id or `{ harness, model?, effort? }`; defaults: Claude Code implements and
   * verifies, Codex reviews and arbitrates.
   */
  harnesses?: Partial<Record<FixRole, RoleHarness>>;
  /**
   * Which supervisor harness this repository's runs prefer for recovery, in
   * order (the graph's `GraphDefinition.supervisor`; the operator's enabled
   * harnesses decide among them). Default `pi`, `claude-code`, `codex`.
   * Independent of `harnesses`, which assign the jobs' agents.
   */
  supervisor?: SupervisorPreference;
  /**
   * The coding agents' wall clock. `timeoutMs`: how long each coding-agent job
   * (plan, implement, review, verify) asks to run, instead of the operator's
   * default (one hour); the operator's `maxTimeoutMs` still caps it, and the
   * run's active time bounds every job. `timeoutContinuations` (default 1, at
   * most 3, 0 turns it off): how many times per Fix generation the controller
   * continues the implementer's own session when it runs out of time after
   * changing the worktree, before a recovery episode.
   */
  agent?: { timeoutMs?: number; timeoutContinuations?: number };
  /**
   * What a run on this repository is expected to need, from measured runs
   * (docs/budgets.md). The graph declares them as its `defaultBudgets`;
   * intake applies them over the controller's defaults, and the task's own
   * `budgets` override them key by key.
   */
  budgets?: GraphBudgetDefaults;
  /**
   * The toolchains this repository's runs need first on `PATH`, name to exact
   * version (`{ "go": "1.27.4", "kind": "0.31.0" }`) or to the repository file
   * that names it (`{ "go": "from:go.mod" }`, read at each run's base commit),
   * docs/design-toolchains.md §2. The graph declares them as its `toolchains`; the task's own
   * `toolchains:` block overrides them name by name, and each version
   * resolves only through the operator's toolchains config.
   */
  toolchains?: Record<string, string>;
  /**
   * The shared review profile (the review kit's `projectreview.ts`), which
   * pr-review and pr-intake-review read too: context documents, design
   * document globs, the principles file and per-aspect review rules.
   */
  projectReview?: unknown;
  /**
   * The repository's formatters (docs/design-issue-fix-graph.md, "Formatting
   * and pinned tests"): each entry runs `argv`, with `{file}` replaced by a
   * repository-relative file path, in a prepared checkout, on a file matching
   * one of its `paths` globs (`**` crosses directories; a glob without a slash
   * also matches the base name). Every matching entry runs, in order. The
   * graph formats an arbiter's proof test before it runs and pins it, and a
   * pinned test that differs from the change's file only in what the
   * formatter normalizes still holds. Absent: pins compare exact bytes.
   */
  format?: FormatterEntry[];
  /**
   * The repository's linters for test files (docs/design-issue-fix-graph.md, "Linted before a test is pinned"): every
   * entry matching a generated test runs on it in a prepared checkout of the change, before the test is proven and
   * pinned. Fixes a linter writes are kept; what it still reports goes back to the test's author. Absent: not linted.
   */
  lint?: LinterEntry[];
  /**
   * The files (or directories) that configure the repository's linters. The change may edit one only when the operator
   * allows it in this run, in an answer with the line `allowEdit: <path>`: a decision record's scope exception does not
   * open them. Absent: they are files like any other.
   */
  lintConfig?: string[];
  /** How this repository's tests must be written and run (docs/design-issue-fix-graph.md, "Testing rules"). */
  testing?: TestingRules;
}

/** One `format` entry: the files it formats and the command that formats one in place. */
export interface FormatterEntry {
  paths: string[];
  argv: string[];
}

/**
 * One `lint` entry, shaped like a `format` entry: in `argv`, `{file}` is the
 * test file's path and `{dir}` its directory (`.` at the repository root), both
 * relative to the repository. `findingsExit` lists the exit codes that mean the
 * linter ran and reports findings (absent: 1); any other failure means it could
 * not run.
 */
export interface LinterEntry {
  paths: string[];
  argv: string[];
  findingsExit?: number[];
}

/**
 * `testing`: `rules` the planner, the implementer and the arbiter follow when
 * they write a test, and which an independent check holds every proof test
 * to; `integration`, the repository's integration tests, which the graph runs
 * through `wrapper` (the runner's own argv appended) so a test of an external
 * service's behaviour can run against the real service. `integration` goes
 * with the single `regression.runner`; with `regression.runners` it is an
 * entry with `names`, `wrapper` and `convention` instead.
 */
export interface TestingRules {
  rules?: string[];
  integration?: IntegrationTests;
}

export interface IntegrationTests {
  /** A regular expression a test's name matches when it is an integration test, such as `^TestIT`. */
  names: string;
  /**
   * The argv the regression runner's own argv is appended to for such a test:
   * it starts what the test needs, runs the appended command (`"$@"` in a
   * `sh -c` wrapper), keeps its exit status and its report file
   * (`$GRAPHLOOM_REPORT_FILE`), and cleans up after itself.
   */
  wrapper: string[];
  /** How integration tests are written here, for the agents (a build tag, a name prefix, an environment variable). */
  convention: string;
}

/** The roles the profile assigns harnesses to. */
export type FixRole = "implementer" | "reviewer" | "verifier" | "arbiter";

/** A checked profile, with its runners resolved and defaults applied. */
export interface Profile extends ProfileData {
  /** Every runner the profile declares, selected per test (runners/select.ts); the legacy form as its equivalent list. */
  runner: TestRunners;
  regressionTimeoutMs: number;
  roles: Record<FixRole, string>;
  /** The model and effort a role's `harnesses` entry names, for the roles that name one; the arbiter's are in `arbiter`. */
  roleSettings: Partial<Record<Exclude<FixRole, "arbiter">, RoleSettings>>;
  /** The arbiter's model and effort: `harnesses.arbiter`'s over `review.arbiter`'s, field by field, defaulted. */
  arbiter: RoleSettings;
  /** `review.maxRulings`, defaulted. */
  maxRulings: number;
  /** `agent.timeoutContinuations`, defaulted. */
  timeoutContinuations: number;
  /** `supervisor`, defaulted. */
  supervisorPreference: SupervisorPreference;
  /** `projectReview`, checked; empty when the profile has none. */
  projectReview: ProjectReview;
  /** `testing.rules`, empty when the profile declares none. */
  testingRules: string[];
}

const MINUTE = 60_000;
const DEFAULT_REGRESSION_TIMEOUT_MS = 30 * MINUTE;
const DEFAULT_TIMEOUT_CONTINUATIONS = 1;
/** The supervisor order with no profile preference: Pi first (design-supervisor-harnesses.md §7.6). */
export const DEFAULT_SUPERVISOR_PREFERENCE: SupervisorPreference = { harnesses: ["pi", "claude-code", "codex"] };
const RESERVED_COMMANDS: ReadonlySet<string> = new Set(Object.values(COMMAND));
const HARNESSES: Readonly<Record<string, string>> = { "claude-code": "Claude Code", codex: "Codex", pi: "Pi" };

export class ProfileError extends Error {
  constructor(message: string) {
    super(`issue-fix profile: ${message}`);
    this.name = "ProfileError";
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");

function need(ok: boolean, message: string): void {
  if (!ok) throw new ProfileError(message);
}

function checkCommand(raw: unknown, where: string): void {
  need(isObject(raw), `${where} must be an object`);
  const c = raw as Record<string, unknown>;
  need(isString(c.id) && /^[A-Za-z0-9_.-]+$/.test(c.id as string), `${where}.id must be a word`);
  need(Array.isArray(c.argv) && c.argv.length > 0 && c.argv.every((a) => typeof a === "string"), `${where}.argv must be a non-empty list of strings`);
  need(c.timeoutMs === undefined || (Number.isSafeInteger(c.timeoutMs) && (c.timeoutMs as number) > 0), `${where}.timeoutMs must be a positive integer`);
}

/** `pullRequest.releaseNote`: a heading a release tool can find, one line of plain words with no Markdown of its own. */
function checkReleaseNote(value: unknown): void {
  if (value === undefined) return;
  need(isObject(value) && isString(value.heading), 'pullRequest.releaseNote must be { "heading": "<the section\'s heading text>" }');
  for (const key of Object.keys(value as object)) need(key === "heading", `pullRequest.releaseNote.${key} is not a release note setting; it has only heading`);
  const heading = (value as { heading: string }).heading;
  need(
    /^[\p{L}\p{N}](?:[\p{L}\p{N} ()/,.&'-]{0,78}[\p{L}\p{N})])?$/u.test(heading) && !/ {2}/.test(heading),
    "pullRequest.releaseNote.heading must be the heading's words alone, at most 80 characters on one line, without the leading # marks",
  );
}

function checkCacheGlobs(c: Record<string, unknown>, where: string, allowed: boolean): void {
  if (c.inputs === undefined && c.outputs === undefined) return;
  need(allowed, `${where}: only a prepare command may declare inputs and outputs`);
  need(c.inputs !== undefined && c.outputs !== undefined, `${where}: inputs and outputs are declared together`);
  for (const field of ["inputs", "outputs"] as const) {
    const globs = c[field];
    need(isStrings(globs) && globs.length > 0 && globs.some((g) => !g.startsWith("!")), `${where}.${field} must list globs, at least one not starting with "!"`);
    for (const g of globs as string[]) {
      const glob = g.startsWith("!") ? g.slice(1) : g;
      need(
        glob.length > 0 && !glob.startsWith("/") && !glob.endsWith("/") && !glob.split("/").some((part) => part === ".." || part === "." || part === ""),
        `${where}.${field} glob "${g}" must be repository-relative, without "..", "." or empty segments`,
      );
    }
  }
}

/** A final command's `inputs`: 1 to 64 Git pathspec globs, at least one not excluding, repository-relative. */
function checkInputGlobs(raw: unknown, where: string): void {
  need(isStrings(raw) && raw.length > 0 && raw.length <= 64 && raw.some((g) => !g.startsWith("!")), `${where} must list 1 to 64 globs, at least one not starting with "!"`);
  for (const g of raw as string[]) {
    const glob = g.startsWith("!") ? g.slice(1) : g;
    need(
      glob.length > 0 && glob.length <= 512 && !glob.startsWith("/") && !glob.startsWith(":") && !glob.endsWith("/") && !glob.split("/").some((part) => part === ".." || part === "." || part === ""),
      `${where} glob "${g}" must be repository-relative, without "..", "." or empty segments`,
    );
  }
}

const REPO_NAME = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const REF_NAME = /^[A-Za-z0-9_.\/:-]{1,255}$/;

/** The name a context document goes by in prompts and messages. */
export function contextName(doc: ContextDocumentRef): string {
  return `${doc.repo !== undefined ? `${doc.repo}:` : ""}${doc.path}${doc.ref !== undefined ? `@${doc.ref}` : ""}`;
}

function checkContext(raw: unknown): void {
  if (raw === undefined) return;
  need(Array.isArray(raw), "issues.context must be a list of documents");
  const seen = new Set<string>();
  (raw as unknown[]).forEach((entry, i) => {
    const where = `issues.context[${i}]`;
    need(isObject(entry), `${where} must be an object`);
    const d = entry as Record<string, unknown>;
    for (const key of Object.keys(d)) need(key === "repo" || key === "path" || key === "ref", `${where}.${key} is not a context document field; they are repo, path and ref`);
    need(isString(d.path), `${where}.path is required`);
    const path = d.path as string;
    need(
      path.length <= 1_000 && !path.includes("\u0000") && path.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
      `${where}.path "${path}" must be repository-relative, without "..", "." or empty segments`,
    );
    need(d.repo === undefined || (typeof d.repo === "string" && REPO_NAME.test(d.repo)), `${where}.repo must be "owner/name"`);
    need(d.ref === undefined || (typeof d.ref === "string" && REF_NAME.test(d.ref)), `${where}.ref must be a branch, tag or commit name`);
    need(d.ref === undefined || d.repo !== undefined, `${where}.ref applies only to a document from another repository (set repo)`);
    const name = contextName(d as unknown as ContextDocumentRef);
    need(!seen.has(name), `${where} repeats ${name}`);
    seen.add(name);
  });
}

function checkEnvironment(env: unknown): void {
  need(isObject(env), "environment must be an object");
  const e = env as Record<string, unknown>;
  for (const key of ["checks", "prepare", "teardown"] as const) {
    if (e[key] === undefined) continue;
    need(Array.isArray(e[key]), `environment.${key} must be a list`);
    (e[key] as unknown[]).forEach((c, i) => {
      checkCommand(c, `environment.${key}[${i}]`);
      checkCacheGlobs(c as Record<string, unknown>, `environment.${key}[${i}]`, key === "prepare");
    });
  }
  // The run-end teardown (docs/design-typescript-core.md §20): its own bound, apart from the checks' 15.
  const teardown = (e.teardown as Array<{ id: string; timeoutMs?: number }> | undefined) ?? [];
  need(teardown.length <= MAX_TEARDOWN_COMMANDS, `environment.teardown declares ${teardown.length} commands; at most ${MAX_TEARDOWN_COMMANDS}`);
  for (const [i, c] of teardown.entries()) need(c.timeoutMs === undefined || c.timeoutMs <= MAX_TEARDOWN_TIMEOUT_MS, `environment.teardown[${i}].timeoutMs must be at most ${MAX_TEARDOWN_TIMEOUT_MS} (30 minutes)`);
  const envIds = [...((e.checks as Array<{ id: string }> | undefined) ?? []), ...((e.prepare as Array<{ id: string }> | undefined) ?? []), ...teardown].map((c) => c.id);
  const repeated = envIds.find((id, i) => envIds.indexOf(id) !== i);
  need(repeated === undefined, `environment: the id ${JSON.stringify(repeated)} is repeated; checks, preparation and teardown ids are unique together`);
  need(!teardown.some((c) => c.id === "issue-fix"), 'environment: the id "issue-fix" is the graph\'s own check');
  if (e.pinnedFiles !== undefined) {
    need(Array.isArray(e.pinnedFiles), "environment.pinnedFiles must be a list");
    for (const [i, f] of (e.pinnedFiles as unknown[]).entries()) {
      need(isObject(f) && isString(f.path) && typeof f.sha256 === "string" && /^[0-9a-f]{64}$/.test(f.sha256), `environment.pinnedFiles[${i}] needs a path and a sha256`);
    }
  }
  const checks = (e.checks as Array<{ id: string }> | undefined) ?? [];
  const prepare = (e.prepare as unknown[] | undefined) ?? [];
  need(
    !checks.some((c) => c.id === "issue-fix") && !prepare.some((c) => (c as { id: string }).id === "issue-fix"),
    'environment: the id "issue-fix" is the graph\'s own check (the context documents exist at the base commit; where the plugin and Go live)',
  );
  need(
    checks.length + prepare.length <= MAX_PROFILE_ENVIRONMENT_COMMANDS,
    `environment declares ${checks.length} checks and ${prepare.length} preparation commands, ${checks.length + prepare.length} in all; at most ${MAX_PROFILE_ENVIRONMENT_COMMANDS}: GraphLoom runs them as one job of at most ${MAX_ENVIRONMENT_COMMANDS} commands, and the graph adds one check of its own`,
  );
  need(checks.some((c) => c.id === "ocr"), 'environment.checks must include an "ocr" check that prints the path of open-code-review, which the code reviewer runs');
}

/**
 * Most commands an environment declaration holds, checks and preparation
 * together: the SDK's describe validation refuses more, because the controller
 * runs them as one job of the command executor, which takes at most 16.
 */
export const MAX_ENVIRONMENT_COMMANDS = 16;
/** Most the profile declares: the graph adds its one check (`issue-fix`) to them. */
export const MAX_PROFILE_ENVIRONMENT_COMMANDS = MAX_ENVIRONMENT_COMMANDS - 1;

const BUDGET_NAMES: ReadonlySet<string> = new Set(GRAPH_BUDGET_KEYS);

function checkBudgets(raw: unknown): void {
  if (raw === undefined) return;
  need(isObject(raw), "budgets must be an object");
  const b = raw as Record<string, unknown>;
  for (const [key, value] of Object.entries(b)) {
    need(BUDGET_NAMES.has(key), `budgets.${key} is not a budget; budgets are ${GRAPH_BUDGET_KEYS.join(", ")}`);
    need(Number.isSafeInteger(value) && (value as number) > 0, `budgets.${key} must be a positive integer`);
  }
  // Per value only: how one budget relates to another (recoveryReserve below
  // agentInvocations) holds for the run's final budgets, once the task's own
  // override them, so the controller checks it after merging every layer.
}

/** Names and exact versions (or `from:<file>`) only: which names a machine can provide, and where, is the operator's toolchains config. */
function checkToolchains(raw: unknown): void {
  if (raw === undefined) return;
  need(isObject(raw), 'toolchains must be an object of toolchain name to exact version, such as { "go": "1.27.4" } or { "go": "from:go.mod" }');
  const entries = Object.entries(raw as Record<string, unknown>);
  need(entries.length > 0, "toolchains names none; list each as \"go\": \"1.27.4\", or remove it");
  need(entries.length <= MAX_GRAPH_TOOLCHAINS, `toolchains names more than ${MAX_GRAPH_TOOLCHAINS} toolchains`);
  for (const [name, version] of entries) {
    need(TOOLCHAIN_NAME.test(name), `toolchains: ${JSON.stringify(name)} is not a toolchain name (lower-case letters, digits and -)`);
    need(isToolchainDeclaration(version), `toolchains.${name} must be an exact version such as "1.27.4" (no range, no path), or "from:<file>" naming the repository file that holds it, such as "from:go.mod"`);
  }
}

/**
 * The profile the task's config holds, checked, or a ProfileError naming the
 * first problem. Deterministic: the same config always gives the same profile.
 */
export function parseProfile(config: unknown): Profile {
  if (config === undefined) throw new ProfileError("the task names no profile: set config: to a profile JSON file in the task file");
  need(isObject(config), "the config must be a JSON object");
  // A profile set gives each graph its own entry, with the set's shared review profile.
  const p = shared(() => profileFor(config, "issue-fix")) as Record<string, unknown>;
  need(isObject(p), "the config must be a JSON object");
  const projectReview = shared(() => parseProjectReview(p.projectReview));
  need(isString(p.name), "name is required");
  need(isString(p.project), "project is required");
  need(isObject(p.issues) && isString(p.issues.owner) && isString(p.issues.repo), "issues needs owner and repo");
  checkContext((p.issues as Record<string, unknown>).context);
  checkLoop(p.loop, p.issues as Record<string, unknown>);
  checkEnvironment(p.environment);
  need(isObject(p.regression), "regression is required");
  const regression = p.regression as Record<string, unknown>;
  need(regression.timeoutMs === undefined || (Number.isSafeInteger(regression.timeoutMs) && (regression.timeoutMs as number) > 0), "regression.timeoutMs must be a positive integer");
  need(Array.isArray(p.commands), "commands must be a list");
  const ids = new Set<string>();
  (p.commands as unknown[]).forEach((raw, i) => {
    checkCommand(raw, `commands[${i}]`);
    const c = raw as Record<string, unknown>;
    need(c.requirement === "passes" || c.requirement === "builds" || c.requirement === "final-checks" || c.requirement === "bench-gates", `commands[${i}].requirement must be passes, builds, final-checks or bench-gates`);
    need(c.tier === undefined || c.tier === "cheap" || c.tier === "full" || c.tier === "final", `commands[${i}].tier must be cheap, full or final`);
    // A final command runs after Fix is accepted, so a Fix requirement would never be met; a Review requirement is met only by a final run.
    need(
      (c.tier === "final") === FINAL_REQUIREMENTS.includes(c.requirement as CommandRequirement),
      `commands[${i}]: a final tier command counts toward final-checks or bench-gates, and only a final tier command may (tier ${c.tier ?? "full"}, requirement ${String(c.requirement)})`,
    );
    need(c.section === undefined || (c.tier === "final" && isString(c.section)), `commands[${i}].section is a pull request heading, for a final tier command only`);
    need(!RESERVED_COMMANDS.has(c.id as string) && !(c.id as string).startsWith(FORMAT_COMMAND_PREFIX), `commands[${i}].id ${JSON.stringify(c.id)} is reserved`);
    need(!ids.has(c.id as string), `commands[${i}].id ${JSON.stringify(c.id)} is repeated`);
    ids.add(c.id as string);
    for (const key of ["label", "statement", "summary"]) need(c[key] === undefined || isString(c[key]), `commands[${i}].${key} must be text`);
    if (c.inputs !== undefined) {
      need(c.tier === "final", `commands[${i}].inputs: only a final tier command declares the inputs its pass is reused on`);
      checkInputGlobs(c.inputs, `commands[${i}].inputs`);
      // Its digest command is `final-inputs-<id>`, and a command id is at most 64 characters.
      need((c.id as string).length <= 51, `commands[${i}].id must be at most 51 characters to declare inputs`);
    }
    need(c.keepResources === undefined || c.keepResources === true || c.keepResources === false, `commands[${i}].keepResources must be true or false`);
    need(c.keepResources !== true || c.tier === "final", `commands[${i}].keepResources: only a final tier command keeps its resources across rounds`);
    need(
      c.keepResources !== true || ((p.environment as { teardown?: unknown[] }).teardown ?? []).length > 0,
      `commands[${i}].keepResources needs environment.teardown: the commands GraphLoom runs when the run ends, to remove what ${String(c.id)} kept`,
    );
    need(c.statement === undefined || c.requirement === "passes", `commands[${i}].statement applies only to a passes command`);
    if (c.writes !== undefined) {
      need(isStrings(c.writes) && c.writes.length > 0, `commands[${i}].writes must be a non-empty list of paths`);
      for (const w of c.writes as string[]) {
        const body = writePath(w);
        need(
          body.length > 0 && !body.startsWith("/") && !body.startsWith("!") && !body.split("/").some((part) => part === ".." || part === "." || part === ""),
          `commands[${i}].writes path "${w}" must be repository-relative, without "..", "." or empty segments`,
        );
      }
    }
  });
  need(isObject(p.testPaths) && isStrings(p.testPaths.suffixes) && (p.testPaths.suffixes as string[]).length > 0, "testPaths.suffixes must be a non-empty list");
  need((p.testPaths as Record<string, unknown>).directories === undefined || isStrings((p.testPaths as Record<string, unknown>).directories), "testPaths.directories must be a list of names");
  need(isStrings(p.protectedPaths) && (p.protectedPaths as string[]).every((s) => s.trim() !== "" && !s.startsWith("!")), "protectedPaths must be a list of paths");
  if (p.changelog !== undefined) {
    need(isObject(p.changelog) && isString(p.changelog.path), "changelog needs a path");
    need((p.changelog as Record<string, unknown>).rule === "first-release-section-entry", 'changelog.rule must be "first-release-section-entry"');
  }
  need(isObject(p.planning) && isString(p.planning.reach), "planning.reach is required");
  need((p.planning as Record<string, unknown>).e2e === undefined || isString((p.planning as Record<string, unknown>).e2e), "planning.e2e must be text");
  need((p.planning as Record<string, unknown>).notes === undefined || isStrings((p.planning as Record<string, unknown>).notes), "planning.notes must be a list of text");
  need(isObject(p.implementation) && isString(p.implementation.conventions), "implementation.conventions is required");
  for (const key of ["checks", "cleanCheckHint"]) {
    const v = (p.implementation as Record<string, unknown>)[key];
    need(v === undefined || isString(v), `implementation.${key} must be text`);
  }
  const selfCheck = (p.implementation as Record<string, unknown>).selfCheck;
  need(selfCheck === undefined || (isStrings(selfCheck) && selfCheck.every((s) => s.trim() !== "")), "implementation.selfCheck must be a list of commands");
  need(isObject(p.review) && isString(p.review.language) && isString(p.review.testFiles) && isStrings(p.review.rules), "review needs language, testFiles and rules");
  const maxReentries = (p.review as Record<string, unknown>).maxReentries;
  need(maxReentries === undefined || (typeof maxReentries === "number" && Number.isInteger(maxReentries) && maxReentries >= 0), "review.maxReentries must be a whole number, 0 or more");
  const maxRulings = (p.review as Record<string, unknown>).maxRulings;
  // Arbitrate's maxVisits is maxRulings + 3, and a node may be visited at most 64 times.
  need(
    maxRulings === undefined || (typeof maxRulings === "number" && Number.isInteger(maxRulings) && maxRulings >= 0 && maxRulings <= 61),
    "review.maxRulings must be a whole number from 0 to 61",
  );
  checkPrinciples((p.review as Record<string, unknown>).principles, p.project as string);
  need(
    (p.review as Record<string, unknown>).principles === undefined || projectReview.principles === undefined,
    "review.principles and projectReview.principles both name a principles file: name it once, in projectReview",
  );
  need(projectReview.principles?.ref === undefined || REPO_NAME.test(p.project as string), 'projectReview.principles.ref reads the file from the repository project names, which must then be "owner/name"');
  need(isObject(p.pullRequest) && isStrings(p.pullRequest.checklist) && isStrings(p.pullRequest.footer), "pullRequest needs checklist and footer lists");
  const e2eNote = (p.pullRequest as Record<string, unknown>).e2eNote;
  need(e2eNote === undefined || isString(e2eNote), "pullRequest.e2eNote must be text");
  checkReleaseNote((p.pullRequest as Record<string, unknown>).releaseNote);
  const reference = (p.pullRequest as Record<string, unknown>).reference;
  if (reference !== undefined) {
    need(isObject(reference) && reference.style === "implements" && isString(reference.subject), 'pullRequest.reference must be { "style": "implements", "subject": "<what is implemented>" }');
    need(
      [...(p.pullRequest as { checklist: string[] }).checklist, ...(p.pullRequest as { footer: string[] }).footer].every((line) => !line.includes("{issue}")),
      "pullRequest.checklist and footer may not use {issue} when pullRequest.reference keeps the issue out of the text",
    );
  }
  const harnesses = p.harnesses ?? {};
  need(isObject(harnesses), "harnesses must be an object");
  const roles: Record<FixRole, string> = { implementer: "claude-code", reviewer: "codex", verifier: "claude-code", arbiter: "codex" };
  const roleSettings: Partial<Record<FixRole, RoleSettings>> = {};
  for (const role of Object.keys(roles) as FixRole[]) {
    const entry = checkRole(role, (harnesses as Record<string, unknown>)[role] ?? roles[role]);
    roles[role] = entry.harness;
    if (entry.settings !== undefined) roleSettings[role] = entry.settings;
  }
  const { arbiter: arbiterSettings, ...otherSettings } = roleSettings;
  const arbiter = resolveArbiter((p.review as Record<string, unknown>).arbiter, roles.arbiter, arbiterSettings);
  // A verifier from the reviewer's own family would judge its own findings.
  need(roles.verifier !== roles.reviewer, "harnesses.verifier must differ from harnesses.reviewer");
  checkBudgets(p.budgets);
  checkToolchains(p.toolchains);
  const supervisorPreference = checkSupervisor(p.supervisor);
  const agent = p.agent ?? {};
  need(isObject(agent), "agent must be an object");
  const a = agent as Record<string, unknown>;
  for (const key of Object.keys(a)) need(key === "timeoutMs" || key === "timeoutContinuations", `agent.${key} is not an agent setting; they are timeoutMs and timeoutContinuations`);
  need(
    a.timeoutMs === undefined || (Number.isSafeInteger(a.timeoutMs) && (a.timeoutMs as number) > 0 && (a.timeoutMs as number) <= MAX_JOB_TIMEOUT_MS),
    `agent.timeoutMs must be a positive integer of at most ${MAX_JOB_TIMEOUT_MS} (one day)`,
  );
  need(
    a.timeoutContinuations === undefined || (Number.isSafeInteger(a.timeoutContinuations) && (a.timeoutContinuations as number) >= 0 && (a.timeoutContinuations as number) <= MAX_TIMEOUT_CONTINUATIONS),
    `agent.timeoutContinuations must be a whole number from 0 to ${MAX_TIMEOUT_CONTINUATIONS}`,
  );
  checkFormat(p.format);
  checkLint(p.lint);
  need(
    p.lintConfig === undefined || (isStrings(p.lintConfig) && (p.lintConfig as string[]).length > 0 && (p.lintConfig as string[]).length <= 32 && (p.lintConfig as string[]).every(repositoryPath)),
    'lintConfig must list 1 to 32 repository-relative paths, without "..", "." or empty segments, such as [".golangci.yml"]',
  );
  const testing = checkTesting(p.testing);
  const entries = checkRunners(regression, testing);
  const data = structuredClone(p) as unknown as ProfileData;
  return {
    ...data,
    runner: testRunners(entries),
    testingRules: testing.rules ?? [],
    regressionTimeoutMs: (regression.timeoutMs as number | undefined) ?? DEFAULT_REGRESSION_TIMEOUT_MS,
    roles,
    roleSettings: otherSettings,
    arbiter,
    maxRulings: (maxRulings as number | undefined) ?? DEFAULT_MAX_RULINGS,
    timeoutContinuations: (a.timeoutContinuations as number | undefined) ?? DEFAULT_TIMEOUT_CONTINUATIONS,
    supervisorPreference,
    projectReview,
  };
}

/** The command ids the graph's formatter jobs use: a profile command may not start with this prefix. */
export const FORMAT_COMMAND_PREFIX = "pin-format";

/** A path or glob relative to the repository, without `..`, `.` or empty segments. */
const repositoryPath = (g: string): boolean => g.length > 0 && g.length <= 512 && !g.startsWith("!") && !g.split("/").some((part) => part === ".." || part === "." || part === "");

/** `lint`, checked like `format`; an entry names `{file}` or `{dir}`. */
function checkLint(raw: unknown): void {
  if (raw === undefined) return;
  need(Array.isArray(raw) && raw.length > 0 && raw.length <= 16, 'lint must list 1 to 16 linters, each { "paths": ["**/*_test.go"], "argv": ["lint", "{file}"], "findingsExit": [1] }');
  (raw as unknown[]).forEach((entry, i) => {
    const where = `lint[${i}]`;
    need(isObject(entry), `${where} must be an object`);
    const l = entry as Record<string, unknown>;
    for (const key of Object.keys(l)) need(key === "paths" || key === "argv" || key === "findingsExit", `${where}.${key} is not a linter field; they are paths, argv and findingsExit`);
    need(isStrings(l.paths) && (l.paths as string[]).length > 0 && (l.paths as string[]).length <= 32 && (l.paths as string[]).every(repositoryPath), `${where}.paths must list 1 to 32 repository-relative globs, without "..", "." or empty segments`);
    need(Array.isArray(l.argv) && l.argv.length > 0 && l.argv.length <= 64 && l.argv.every((a) => typeof a === "string") && (l.argv[0] as string).trim() !== "", `${where}.argv must be a non-empty list of strings that starts with a program`);
    need((l.argv as string[]).some((a) => a.includes("{file}") || a.includes("{dir}")), `${where}.argv must name what to lint as {file} (the test file) or {dir} (its directory)`);
    need(
      l.findingsExit === undefined || (Array.isArray(l.findingsExit) && l.findingsExit.length > 0 && l.findingsExit.every((n) => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 125)),
      `${where}.findingsExit must list exit codes from 1 to 125: those that mean the linter ran and reports findings`,
    );
  });
}

/** `format`, checked: 1 to 16 entries, each with repository-relative globs and an argv naming `{file}`. */
function checkFormat(raw: unknown): void {
  if (raw === undefined) return;
  need(Array.isArray(raw) && raw.length > 0 && raw.length <= 16, 'format must list 1 to 16 formatters, each { "paths": ["**/*.go"], "argv": ["gofmt", "-w", "{file}"] }');
  (raw as unknown[]).forEach((entry, i) => {
    const where = `format[${i}]`;
    need(isObject(entry), `${where} must be an object`);
    const f = entry as Record<string, unknown>;
    for (const key of Object.keys(f)) need(key === "paths" || key === "argv", `${where}.${key} is not a formatter field; they are paths and argv`);
    need(isStrings(f.paths) && (f.paths as string[]).length > 0 && (f.paths as string[]).length <= 32, `${where}.paths must list 1 to 32 globs`);
    for (const g of f.paths as string[]) {
      need(
        g.length > 0 && g.length <= 512 && !g.startsWith("/") && !g.startsWith("!") && !g.endsWith("/") && !g.split("/").some((part) => part === ".." || part === "." || part === ""),
        `${where}.paths glob "${g}" must be repository-relative, without "..", "." or empty segments`,
      );
    }
    need(Array.isArray(f.argv) && f.argv.length > 0 && f.argv.length <= 64 && f.argv.every((a) => typeof a === "string"), `${where}.argv must be a non-empty list of strings`);
    need((f.argv as string[])[0]!.trim() !== "", `${where}.argv must name a program`);
    need((f.argv as string[]).some((a) => a.includes("{file}")), `${where}.argv must name the file to format as {file}, such as ["gofmt", "-w", "{file}"]`);
  });
}

/** `testing`, checked. */
function checkTesting(raw: unknown): TestingRules {
  if (raw === undefined) return {};
  need(isObject(raw), 'testing must be { "rules": [...], "integration": {...} }');
  const t = raw as Record<string, unknown>;
  for (const key of Object.keys(t)) need(key === "rules" || key === "integration", `testing.${key} is not a testing field; they are rules and integration`);
  need(
    t.rules === undefined || (isStrings(t.rules) && (t.rules as string[]).length <= 32 && (t.rules as string[]).every((r) => r.trim() !== "" && r.length <= 2_000)),
    "testing.rules must be a list of at most 32 rules, each non-empty text of at most 2000 characters",
  );
  if (t.integration === undefined) return t.rules !== undefined ? { rules: [...(t.rules as string[])] } : {};
  need(isObject(t.integration), 'testing.integration must be { "names": "<regex>", "wrapper": [...], "convention": "<text>" }');
  const it = t.integration as Record<string, unknown>;
  for (const key of Object.keys(it)) need(key === "names" || key === "wrapper" || key === "convention", `testing.integration.${key} is not an integration field; they are names, wrapper and convention`);
  need(isString(it.names) && (it.names as string).length <= 200, "testing.integration.names is required: a regular expression matching an integration test's name, such as ^TestIT");
  let names: RegExp | undefined;
  try {
    names = new RegExp(it.names as string);
  } catch {
    names = undefined;
  }
  need(names !== undefined, `testing.integration.names ${JSON.stringify(it.names)} is not a regular expression`);
  need(Array.isArray(it.wrapper) && it.wrapper.length > 0 && it.wrapper.length <= 64 && it.wrapper.every((a) => typeof a === "string") && (it.wrapper[0] as string).trim() !== "", "testing.integration.wrapper must be a non-empty list of strings: the argv the regression runner's argv is appended to");
  need(isString(it.convention), "testing.integration.convention is required: how integration tests are written in this repository, for the agents");
  return {
    ...(t.rules !== undefined ? { rules: [...(t.rules as string[])] } : {}),
    integration: { names: it.names as string, wrapper: [...(it.wrapper as string[])], convention: it.convention as string },
  };
}

const MAX_RUNNERS = 16;

/**
 * The runner list: `regression.runners` checked, or the legacy
 * `regression.runner` (with `testing.integration`) as the equivalent list,
 * the integration entry first, so every existing profile runs the same argv.
 */
function checkRunners(regression: Record<string, unknown>, testing: TestingRules): RunnerEntry[] {
  const kinds = Object.keys(RUNNERS).join(", ");
  if (regression.runners === undefined) {
    const kind = runnerById(String(regression.runner));
    need(kind !== undefined, `regression.runner must be one of ${kinds}`);
    const integration = testing.integration;
    return [
      ...(integration !== undefined ? [{ index: 1, kind: kind!, runner: kind!.id, names: integration.names, wrapper: [...integration.wrapper], convention: integration.convention }] : []),
      { index: integration !== undefined ? 2 : 1, kind: kind!, runner: kind!.id },
    ];
  }
  need(regression.runner === undefined, "regression.runner and regression.runners cannot both be set: list every runner in regression.runners");
  need(
    testing.integration === undefined,
    "testing.integration cannot be combined with regression.runners: declare the integration tests as a regression.runners entry with names, wrapper and convention",
  );
  need(Array.isArray(regression.runners) && regression.runners.length > 0 && regression.runners.length <= MAX_RUNNERS, `regression.runners must list 1 to ${MAX_RUNNERS} runners, each { "runner": "go-test", "paths": [...], "names": "<regex>" }`);
  const entries: RunnerEntry[] = [];
  (regression.runners as unknown[]).forEach((raw, i) => {
    const where = `regression.runners[${i}]`;
    need(isObject(raw), `${where} must be an object`);
    const r = raw as Record<string, unknown>;
    for (const key of Object.keys(r)) need(RUNNER_FIELDS.includes(key), `${where}.${key} is not a runner field; they are ${listAnd(RUNNER_FIELDS)}`);
    const kind = runnerById(String(r.runner));
    need(kind !== undefined, `${where}.runner must be one of ${kinds}`);
    if (r.paths !== undefined) {
      need(isStrings(r.paths) && (r.paths as string[]).length > 0 && (r.paths as string[]).length <= 32, `${where}.paths must list 1 to 32 test-file globs`);
      for (const g of r.paths as string[]) {
        need(
          g.length > 0 && g.length <= 512 && !g.startsWith("/") && !g.startsWith("!") && !g.endsWith("/") && !g.split("/").some((part) => part === ".." || part === "." || part === ""),
          `${where}.paths glob "${g}" must be repository-relative, without "..", "." or empty segments`,
        );
      }
    }
    if (r.names !== undefined) {
      need(isString(r.names) && (r.names as string).length <= 200, `${where}.names must be a regular expression of at most 200 characters matching a test's name, such as ^TestIT`);
      let ok = true;
      try {
        new RegExp(r.names as string);
      } catch {
        ok = false;
      }
      need(ok, `${where}.names ${JSON.stringify(r.names)} is not a regular expression`);
    }
    need(
      r.wrapper === undefined || (Array.isArray(r.wrapper) && r.wrapper.length > 0 && r.wrapper.length <= 64 && r.wrapper.every((a) => typeof a === "string") && (r.wrapper[0] as string).trim() !== ""),
      `${where}.wrapper must be a non-empty list of strings: the argv the runner's argv is appended to`,
    );
    need(r.convention === undefined || (isString(r.convention) && (r.convention as string).length <= 2_000), `${where}.convention must be non-empty text of at most 2000 characters: how such tests are written here, for the agents`);
    // A runner after one that selects every test would never run anything.
    const all = entries.find((e) => e.paths === undefined && e.names === undefined);
    need(all === undefined, `${where} can never be selected: regression.runners[${(all?.index ?? 1) - 1}] has neither paths nor names, so it selects every test; put it last`);
    entries.push({
      index: i + 1,
      kind: kind!,
      runner: kind!.id,
      ...(r.paths !== undefined ? { paths: [...(r.paths as string[])] } : {}),
      ...(r.names !== undefined ? { names: r.names as string } : {}),
      ...(r.wrapper !== undefined ? { wrapper: [...(r.wrapper as string[])] } : {}),
      ...(r.convention !== undefined ? { convention: r.convention as string } : {}),
    });
  });
  return entries;
}

const RUNNER_FIELDS = ["runner", "paths", "names", "wrapper", "convention"];

/**
 * How the agents that write a test are told which runner runs it: for a
 * profile with one runner and no selection, the runner and how a test is
 * named (as before 0.31); otherwise every runner in order, with its
 * selection, its convention and how its tests are named, and the rule that
 * the first matching runner runs a test.
 */
export function runnerGuidance(profile: Pick<Profile, "runner">): string[] {
  const entries = profile.runner.entries;
  const only = entries[0]!;
  if (entries.length === 1 && only.paths === undefined && only.names === undefined && only.wrapper === undefined && only.convention === undefined) {
    return [`The regression runner is ${only.kind.id}. ${only.kind.testFieldHelp}.`];
  }
  return [
    "The repository's regression runners. The controller runs each test (a regression test, a reproduction, a proof test) with the first runner in this order whose selection matches the test's file and its name; a test no runner selects cannot be run. Write each test as the kind of test that can show the behaviour it asserts, where and as that kind's runner selects it:",
    ...entries.map((e) =>
      [
        `${e.index}. ${e.kind.id} for ${describeSelection(e)}${e.wrapper !== undefined ? ", run through the repository's wrapper, which starts the services such a test needs, so it runs against the real service" : ""}.`,
        ...(e.convention !== undefined ? [e.convention.trim()] : []),
        `For this runner, ${e.kind.testFieldHelp}.`,
      ].join(" "),
    ),
  ];
}

/** Whether the profile describes its runners beyond one plain runner, so the agents need the list. */
export const hasRunnerList = (profile: Pick<Profile, "runner">): boolean => runnerGuidance(profile).length > 1;

/** The formatters for `path`, in declaration order; empty when none matches or the profile declares none. */
export function formattersFor(profile: Pick<ProfileData, "format">, path: string): FormatterEntry[] {
  return (profile.format ?? []).filter((f) => matchesGeneratedGlob(f.paths, path));
}

/** The linters for the test file `path`, in declaration order; empty when none matches or the profile declares none. */
export function lintersFor(profile: Pick<ProfileData, "lint">, path: string): LinterEntry[] {
  return (profile.lint ?? []).filter((l) => matchesGeneratedGlob(l.paths, path));
}

/** The formatters for `path` as people read them, such as `gofmt -w {file}`; or linters. */
export const describeFormatters = (entries: ReadonlyArray<Pick<FormatterEntry, "argv">>): string => listAnd(entries.map((f) => `\`${f.argv.join(" ")}\``));

/**
 * What the agents that write tests are told about this repository's testing
 * rules, its formatters and its linters: lines for an assignment, empty when the profile
 * declares none. The runners, with an integration runner's convention, are
 * `runnerGuidance`.
 */
export function testingGuidance(profile: Profile): string[] {
  const lines = [
    ...profile.testingRules.map((r) => `- ${r}`),
    ...(profile.format !== undefined
      ? [`- Formatting: write every file as the repository's formatter leaves it (${profile.format.map((f) => `${describeFormatters([f])} for ${f.paths.join(", ")}`).join("; ")}); the controller formats a proof test with it before running and pinning it.`]
      : []),
    ...(profile.lint !== undefined
      ? [`- Linting: every test passes the repository's linter (${profile.lint.map((l) => `${describeFormatters([l])} for ${l.paths.join(", ")}`).join("; ")}); the controller lints a test that is to be pinned before it runs it, and returns one with findings to its author.`]
      : []),
  ];
  return lines.length > 0 ? ["The repository's testing rules, which every test you write follows:", ...lines] : [];
}

/** A shared-profile parse (the review kit's), its problem reported as this profile's. */
function shared<T>(read: () => T): T {
  try {
    return read();
  } catch (err) {
    if (err instanceof ProjectReviewError) throw new ProfileError(err.message);
    throw err;
  }
}

/** A GitHub login: what the `assignee` filter takes, not its `none` and `*` wildcards. */
const NAME_PART = /^[A-Za-z0-9_.-]{1,100}$/;
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const SINCE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z)?$/;

/** The instant `since` names in milliseconds, or undefined when it is not a real calendar date or UTC instant. */
export function sinceMs(since: string): number | undefined {
  if (!SINCE.test(since)) return undefined;
  const ms = Date.parse(since.length === 10 ? `${since}T00:00:00Z` : since);
  if (Number.isNaN(ms)) return undefined;
  // A rolled-over date such as 2026-02-30 parses; it is not a date.
  return new Date(ms).toISOString().slice(0, 10) === since.slice(0, 10) ? ms : undefined;
}

/** `loop`, checked: an optional section, but with one the assignee is required. */
function checkLoop(raw: unknown, issues: Record<string, unknown>): void {
  if (raw === undefined) return;
  for (const key of ["owner", "repo"]) need(typeof issues[key] === "string" && NAME_PART.test(issues[key] as string), `issues.${key} must match ${NAME_PART} for a loop`);
  need(isObject(raw), 'loop must be an object such as { "assignee": "<login>" }');
  const l = raw as Record<string, unknown>;
  for (const key of Object.keys(l)) need(["assignee", "state", "labels", "since", "skipBlocked", "skipUmbrellas", "milestones", "maxAwaitingReview"].includes(key), `loop.${key} is not a loop setting; they are assignee, state, labels, since, skipBlocked, skipUmbrellas, milestones and maxAwaitingReview`);
  need(typeof l.assignee === "string" && LOGIN.test(l.assignee) && l.assignee !== "none", "loop.assignee is required: a GitHub login (the loop runs only for that user's issues)");
  need(l.state === undefined || l.state === "open" || l.state === "closed" || l.state === "all", "loop.state must be open, closed or all");
  if (l.labels !== undefined) {
    need(isObject(l.labels), 'loop.labels must be { "any": [...], "none": [...] }');
    const labels = l.labels as Record<string, unknown>;
    for (const key of Object.keys(labels)) {
      need(key === "any" || key === "none", `loop.labels.${key} is not a label rule; they are any and none`);
      const list = labels[key];
      need(Array.isArray(list) && list.length <= 20 && list.every((x) => isString(x) && (x as string).length <= 100), `loop.labels.${key} must be a list of at most 20 label names`);
    }
  }
  need(l.since === undefined || (typeof l.since === "string" && sinceMs(l.since) !== undefined), "loop.since must be a date such as 2026-11-01 or an instant such as 2026-11-01T00:00:00Z");
  for (const key of ["skipBlocked", "skipUmbrellas"]) need(l[key] === undefined || typeof l[key] === "boolean", `loop.${key} must be true or false`);
  need(l.milestones === undefined || l.milestones === "in-order", 'loop.milestones must be "in-order" (or absent: milestones do not order the loop)');
  need(l.maxAwaitingReview === undefined || (Number.isSafeInteger(l.maxAwaitingReview) && (l.maxAwaitingReview as number) >= 0), "loop.maxAwaitingReview must be a whole number of at least 0 (or absent: no limit)");
}

/** A role's `harnesses` entry: a harness id, or the harness with the model and effort its options support (Pi takes no effort). */
function checkRole(role: FixRole, v: unknown): { harness: string; settings?: RoleSettings } {
  const harnesses = Object.keys(HARNESSES).join(", ");
  if (!isObject(v)) {
    need(typeof v === "string" && HARNESSES[v] !== undefined, `harnesses.${role} must be one of ${harnesses}, or an object with harness, model and effort`);
    return { harness: v as string };
  }
  const { harness, model, effort, ...rest } = v as Record<string, unknown>;
  for (const key of Object.keys(rest)) need(false, `harnesses.${role}.${key} is not a role setting; they are harness, model and effort`);
  need(typeof harness === "string" && HARNESSES[harness] !== undefined, `harnesses.${role}.harness must be one of ${harnesses}`);
  need(model === undefined || (isString(model) && !/[\u0000-\u001f]/.test(model as string)), `harnesses.${role}.model must be a model name`);
  checkEffort(`harnesses.${role}.effort`, harness as string, effort);
  return { harness: harness as string, settings: { ...(model !== undefined ? { model: model as string } : {}), ...(effort !== undefined ? { effort: effort as string } : {}) } };
}

function checkEffort(field: string, harness: string, effort: unknown): void {
  const efforts = EFFORTS[harness] ?? [];
  need(effort === undefined || (isString(effort) && efforts.includes(effort as string)), efforts.length > 0 ? `${field} must be one of ${efforts.join(", ")} for ${harness}` : `${field} is not supported: ${harness} takes no effort`);
}

/**
 * The arbiter's model and effort. A plain harness id leaves `review.arbiter` (or its default) as it was before roles had
 * settings. An object wins over `review.arbiter` field by field; the default, a Codex model, then stands in only on Codex.
 */
function resolveArbiter(raw: unknown, harness: string, own: RoleSettings | undefined): RoleSettings {
  if (own === undefined) return checkArbiter(raw);
  const arbiter = { ...(raw !== undefined || harness === "codex" ? checkArbiter(raw) : {}), ...own };
  checkEffort(own.effort !== undefined ? "harnesses.arbiter.effort" : "review.arbiter.effort", harness, arbiter.effort);
  return arbiter;
}

/** `review.arbiter`, checked, or the default model and effort. */
function checkArbiter(raw: unknown): { model: string; effort?: string } {
  if (raw === undefined) return { ...DEFAULT_ARBITER };
  need(isObject(raw), 'review.arbiter must be { "model": "<name>", "effort": "<level>" }');
  const a = raw as Record<string, unknown>;
  for (const key of Object.keys(a)) need(key === "model" || key === "effort", `review.arbiter.${key} is not an arbiter setting; they are model and effort`);
  need(isString(a.model), "review.arbiter.model is required");
  need(a.effort === undefined || isString(a.effort), "review.arbiter.effort must be text");
  return { model: a.model as string, ...(a.effort !== undefined ? { effort: a.effort as string } : {}) };
}

/** `review.principles`: a repository-relative path, and a ref only where `project` names a repository to read it from. */
function checkPrinciples(raw: unknown, project: string): void {
  if (raw === undefined) return;
  need(isObject(raw), 'review.principles must be { "path": "<file>", "ref": "<branch, tag or commit>" }');
  const d = raw as Record<string, unknown>;
  for (const key of Object.keys(d)) need(key === "path" || key === "ref", `review.principles.${key} is not a principles field; they are path and ref`);
  need(isString(d.path), "review.principles.path is required");
  const path = d.path as string;
  need(
    path.length <= 1_000 && !path.includes("\u0000") && path.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
    `review.principles.path "${path}" must be repository-relative, without "..", "." or empty segments`,
  );
  need(d.ref === undefined || (typeof d.ref === "string" && REF_NAME.test(d.ref)), "review.principles.ref must be a branch, tag or commit name");
  need(d.ref === undefined || REPO_NAME.test(project), 'review.principles.ref reads the file from the repository project names, which must then be "owner/name"');
}

/**
 * The principles file as a document the run reads like a context document: in the worktree at the base, or from `project`
 * at `ref`. It is `review.principles` or the shared review profile's, never both.
 */
export function principlesRef(profile: Pick<Profile, "project" | "review" | "projectReview">): ContextDocumentRef | undefined {
  const p = profile.review.principles ?? profile.projectReview.principles;
  if (p === undefined) return undefined;
  return { path: p.path, ...(p.ref !== undefined ? { repo: profile.project, ref: p.ref } : {}) };
}

/** Every document the run pins: the context documents, then the principles file. */
export function pinnedRefs(profile: Pick<Profile, "project" | "review" | "issues" | "projectReview">): ContextDocumentRef[] {
  const principles = principlesRef(profile);
  const refs = contextRefs(profile);
  return principles !== undefined && !refs.some((r) => contextName(r) === contextName(principles)) ? [...refs, principles] : refs;
}

/** The profile's `supervisor` preference, checked, or the default order. */
function checkSupervisor(raw: unknown): SupervisorPreference {
  if (raw === undefined) return structuredClone(DEFAULT_SUPERVISOR_PREFERENCE);
  need(isObject(raw), "supervisor must be an object");
  const s = raw as Record<string, unknown>;
  for (const key of Object.keys(s)) need(key === "harnesses" || key === "models" || key === "required", `supervisor.${key} is not a supervisor setting; they are harnesses, models and required`);
  const known: readonly string[] = SUPERVISOR_HARNESSES;
  need(isStrings(s.harnesses) && (s.harnesses as string[]).length > 0, "supervisor.harnesses must be a non-empty list");
  const harnesses = s.harnesses as string[];
  for (const h of harnesses) need(known.includes(h), `supervisor.harnesses: ${JSON.stringify(h)} is not one of ${known.join(", ")}`);
  need(new Set(harnesses).size === harnesses.length, "supervisor.harnesses must not repeat a harness");
  if (s.models !== undefined) {
    need(isObject(s.models), "supervisor.models must be an object of model lists by harness");
    for (const [h, list] of Object.entries(s.models as Record<string, unknown>)) {
      need(known.includes(h), `supervisor.models.${h} is not one of ${known.join(", ")}`);
      need(isStrings(list) && (list as string[]).every((m) => m.trim() !== ""), `supervisor.models.${h} must be a list of model names`);
    }
  }
  need(s.required === undefined || typeof s.required === "boolean", "supervisor.required must be true or false");
  return structuredClone(s) as unknown as SupervisorPreference;
}

/** The context documents the profile declares, in order: `issues.context`, then the shared review profile's not already named. */
export const contextRefs = (profile: Pick<Profile, "issues" | "projectReview">): ContextDocumentRef[] => mergeDocuments(profile.issues.context ?? [], profile.projectReview.context);

/** `owner/repo#N`. */
export function issueRef(profile: Profile, issue: number): string {
  return `${profile.issues.owner}/${profile.issues.repo}#${issue}`;
}

/** A path RED may apply to the base commit: a test file, or anything under a test-data directory. */
export function isTestPath(profile: Profile, path: string): boolean {
  if (profile.testPaths.suffixes.some((s) => path.endsWith(s))) return true;
  const dirs = profile.testPaths.directories ?? [];
  return path.split("/").slice(0, -1).some((part) => dirs.includes(part));
}

export function commandsFor(profile: Profile, requirement: CommandRequirement): ProfileCommand[] {
  return profile.commands.filter((c) => c.requirement === requirement);
}

/** A `writes` entry as a path: a trailing `/**` or `/` names the directory itself. */
const writePath = (w: string): string => w.replace(/\/\*\*$/, "").replace(/\/$/, "");

/** Every path some command's `writes` declares, as plain paths. */
export function regeneratedPaths(profile: Pick<ProfileData, "commands">): string[] {
  return [...new Set(profile.commands.flatMap((c) => (c.writes ?? []).map(writePath)))];
}

/**
 * The protected paths the implementer is held to: those no command regenerates.
 * A protected path inside a declared `writes` path is writable by design.
 */
export function enforcedProtectedPaths(profile: Pick<ProfileData, "commands" | "protectedPaths">): string[] {
  const regenerated = regeneratedPaths(profile);
  return profile.protectedPaths.filter((p) => !regenerated.some((w) => p === w || p.startsWith(`${w}/`)));
}

/** Declared `writes` paths inside a protected directory the implementer is still held to: `+` scope entries re-allowing them. */
export function regeneratedExceptions(profile: Pick<ProfileData, "commands" | "protectedPaths">): string[] {
  const held = enforcedProtectedPaths(profile);
  return regeneratedPaths(profile).filter((w) => held.some((p) => w.startsWith(`${p}/`))).map((w) => `+${w}`);
}

export const commandTier = (c: ProfileCommand): CommandTier => c.tier ?? "full";

/** Whether the profile splits its checks into two jobs: only when some command is declared `cheap`. */
export const isTiered = (profile: Profile): boolean => profile.commands.some((c) => commandTier(c) === "cheap");

/** The profile's commands in one tier; an untiered profile has every command in `full`. */
export const commandsInTier = (profile: Profile, tier: CommandTier): ProfileCommand[] => profile.commands.filter((c) => commandTier(c) === tier);

/** The commands of a candidate's Fix checks: every command that is not `final`. */
export const checkCommands = (profile: Pick<ProfileData, "commands">): ProfileCommand[] => profile.commands.filter((c) => commandTier(c) !== "final");

/** The commands that run once, after code review converged: the `final` tier. */
export const finalCommands = (profile: Pick<ProfileData, "commands">): ProfileCommand[] => profile.commands.filter((c) => commandTier(c) === "final");

/** Whether a passed final run may be reused: every final command declares the inputs it depends on. */
export const finalReusable = (profile: Pick<ProfileData, "commands">): boolean => {
  const finals = finalCommands(profile);
  return finals.length > 0 && finals.every((c) => c.inputs !== undefined);
};

export const commandLabel = (c: ProfileCommand): string => c.label ?? c.argv.join(" ");
export const commandStatement = (c: ProfileCommand): string => c.statement ?? `${commandLabel(c)} passes`;
export const commandSummary = (c: ProfileCommand): string => c.summary ?? `\`${commandLabel(c)}\``;

/** A harness id as people read it. */
export function harnessName(harness: string): string {
  return HARNESSES[harness] ?? harness;
}

/** "a", "a and b", "a, b and c". */
export function listAnd(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** A request line that overrides Triage for the run (`ignorePullRequests: [...]`, `force: ...`; triage.ts): never the issue. */
export const TRIAGE_OVERRIDE_LINE = /^\s*(ignorePullRequests|force)\s*:/;

/**
 * The issue the request names: `owner/repo#N` for the profile's issue repository, or the first `#N`, outside
 * the Triage override lines (whose pull request numbers may be written `#37`).
 */
export function requestedIssue(text: string, profile: Profile): number | undefined {
  const request = text.split(/\r?\n/).filter((line) => !TRIAGE_OVERRIDE_LINE.test(line)).join("\n");
  const repo = `${profile.issues.owner}/${profile.issues.repo}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`${repo}#(\\d+)`).exec(request) ?? /#(\d+)\b/.exec(request);
  return match !== null ? Number(match[1]) : undefined;
}
