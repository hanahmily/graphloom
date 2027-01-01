// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The pr-review profile (design-pr-review-graph.md §3.2): everything
 * repository-specific, as JSON data the task's `config:` file supplies. The
 * controller passes it opaquely; only this module reads it. Unknown fields
 * are refused, as issue-fix's parser refuses them.
 */
import { MAX_TERM_CHARS, MAX_TERM_WORDS, MIN_TERM_WORDS, plainProblem, wordCount } from "./concise.js";
import { ROOTS } from "./plainwords.js";
import { parsePrKind, type PrKindConfig } from "./prkind.js";
import { confinementProblem, GRAPH_BUDGET_KEYS, isToolchainDeclaration, MAX_GRAPH_TOOLCHAINS, MAX_JOB_TIMEOUT_MS, SUPERVISOR_HARNESSES, TOOLCHAIN_NAME, type EnvironmentCommand, type GraphBudgetDefaults, type SupervisorPreference } from "@graphloom/sdk";
import { ASPECTS, isAspect, type Aspect, type RuleEntry } from "./aspects.js";
import { RESERVED_CHECKS } from "./constants.js";
import { checkRuleEntries, mergeDocuments, mergeRules, parseProjectReview, profileFor, ProjectReviewError, type ProjectReview } from "./projectreview.js";
import { parseReviewLoop, parseStageLabels, type ReviewLoop, type StageLabelsConfig } from "./stagelabels.js";

export type SectionId = string;

/** One deterministic matcher over the pinned patches (design §6.3). */
export type DetectorConfig =
  | { kind: "paths"; globs: string[]; label?: string }
  | { kind: "added-line"; pattern: string; files?: string[]; label?: string }
  | { kind: "manifest"; files: string[] }
  | { kind: "removed"; files?: string[] }
  | { kind: "deprecated"; files?: string[] };

export interface SectionConfig {
  id: SectionId;
  title?: string;
  /** What the section means in this repository; handed to the agents as text. */
  meaning?: string;
  /** Changed files matching these globs must appear in this section. */
  routing?: string[];
  detectors?: DetectorConfig[];
}

export interface SymbolPack {
  language: string;
  globs: string[];
  /** Top-level declaration patterns: JavaScript regular expressions with a named group `name` (see packs.ts). */
  definitions?: string[];
  /** Class member patterns, same shape. */
  members?: string[];
  /** POSIX extended expression that selects a file's declaration lines from the base commit. */
  grep?: string;
  testFiles?: string[];
  testNames?: string[];
}

export interface ContextRef {
  repo?: string;
  path: string;
  ref?: string;
}

export interface Limits {
  maxFiles: number;
  maxPatchBytes: number;
  maxNewSymbols: number;
  /** Past these the pull request is refused; between a `max*` and its hard cap it is reviewed in large mode (design §6.9). */
  hardMaxFiles: number;
  hardMaxPatchBytes: number;
  hardMaxNewSymbols: number;
  /** Large mode's area partition: an area splits above `areaMaxBytes` and sibling groups under `areaMinBytes` merge. */
  areaMaxBytes: number;
  areaMinBytes: number;
}

export interface MetricsConfig {
  /** Generated-file globs, skipped by the metrics tools. */
  generated: string[];
  /** Only the static tools run (the intake review, design-pr-review-split §3.4): complexity and nesting, no coverage, CRAP or mutation. Set by the parser, never by a profile. */
  staticOnly?: true;
  /** Run the PR's tests for coverage (default true). */
  coverage: boolean;
  mutation: { enabled: boolean; timeBudgetMs?: number };
  /** Per language: which changed files are measured, by glob. */
  files: Partial<Record<"go" | "typescript", string[]>>;
  /** The Docker sandbox's image and limits per language, over the defaults (`resolveSandbox`). */
  sandbox?: Partial<Record<"go" | "typescript", SandboxConfig>>;
}

/** What a profile may say about one language's Docker sandbox; the rest is the default. */
export interface SandboxConfig {
  /** `name@sha256:<digest>`; a tag is refused. */
  image?: string;
  cpus?: number;
  /** Memory, and swap equal to it. */
  memory?: string;
  pids?: number;
  /** Size of `/tmp`. */
  tmp?: string;
  /** Wall clock of each container. */
  wallClockMs?: number;
  /**
   * Host directories mounted read-only into the container (tools, offline caches): each is named, and the container sees its
   * resolved path in `GRAPHLOOM_MOUNT_<NAME>`. Never a path of the pull request (design §12.2).
   */
  readOnly?: SandboxMount[];
  /**
   * Commands run inside the same container configuration, in the checkout, before the tests (Go only in this version):
   * code generation the repository does not commit. Never run on the host.
   */
  setup?: SandboxSetupStep[];
  /**
   * Go build tags (`-tags=a,b`) the coverage `go test` compiles with: the ones the repository's own CI passes. Never applied
   * to the setup commands. Go only.
   */
  buildTags?: string[];
  /**
   * A Ginkgo label filter (`-args -ginkgo.label-filter=<filter>`) for the test binaries that use Ginkgo, as the repository's own CI
   * passes it (BanyanDB: `!slow`). Other test binaries do not get it. Go only.
   */
  ginkgoLabelFilter?: string;
}

/** A host directory a sandbox mounts read-only. */
export interface SandboxMount {
  /** `[a-z][a-z0-9-]*`, unique per language. */
  name: string;
  /** Absolute, or `~/…` for the operator's home. */
  path: string;
}

/** One sandboxed setup command. */
export interface SandboxSetupStep {
  /** `[a-z][a-z0-9-]*`, unique per language. */
  id: string;
  argv: string[];
}

export const MOUNT_NAME = /^[a-z][a-z0-9-]{0,31}$/;
export const MAX_MOUNTS = 8;
export const MAX_SETUP_STEPS = 8;
export const BUILD_TAG = /^[A-Za-z0-9_.]+$/;
export const MAX_BUILD_TAGS = 16;
/** The characters of a Ginkgo label-filter expression the profile accepts, and its longest length. */
export const GINKGO_LABEL_FILTER = /^[A-Za-z0-9_.\-!&|() ,/]+$/;
export const MAX_GINKGO_LABEL_FILTER_CHARS = 200;
/** An argv element's longest text; the whole setup must also fit the coverage command's spec. */
const MAX_SETUP_ARG_CHARS = 2_000;

export type ReviewerRole = `reviewer-${Aspect}`;
export type VerifierRole = `verifier-${Aspect}`;
export type Role = "reporter" | "diagrammer" | "report-checker" | "questioner" | "answerer" | "batch-answerer" | "answer-checker" | ReviewerRole | VerifierRole;
export const reviewerRole = (a: Aspect): ReviewerRole => `reviewer-${a}`;
export const verifierRole = (a: Aspect): VerifierRole => `verifier-${a}`;
export const ROLES: readonly Role[] = [
  "reporter", "diagrammer", "report-checker", "questioner", "answerer", "batch-answerer", "answer-checker",
  ...ASPECTS.map(reviewerRole), ...ASPECTS.map(verifierRole),
];

/** The roles only the intake review runs (design-pr-review-split §7.2): `pr-review` accepts their `harnesses` entries unread. */
export const DESIGN_ROLES: readonly Role[] = ["questioner", "answerer", "batch-answerer", "answer-checker"];
/** The roles `pr-review` runs: the report-only prelude's, and each aspect's reviewer and verifier. */
export const REVIEW_ROLES: readonly Role[] = ROLES.filter((r) => !DESIGN_ROLES.includes(r));

/** The harness each role defaults to (design §13.1). */
const DEFAULT_ROLES: Record<Role, string> = {
  reporter: "claude-code",
  // Optional: absent, it takes the reporter's harness, model and effort too (checkRoles).
  diagrammer: "claude-code",
  "report-checker": "codex",
  questioner: "codex",
  answerer: "claude-code",
  // Optional: absent, it takes the answerer's harness, model and effort too (checkRoles).
  "batch-answerer": "claude-code",
  "answer-checker": "codex",
  // A reviewer runs on Claude Code unless the profile names another (design-pr-review-split §7.2); a verifier takes the first other harness of its preference (checkRoles).
  "reviewer-correctness": "claude-code",
  "reviewer-maintainability": "claude-code",
  "reviewer-security": "claude-code",
  "verifier-correctness": "codex",
  "verifier-maintainability": "codex",
  "verifier-security": "pi",
};

/** The harnesses a verifier takes the first of that is not its reviewer's (design §13.1): Pi first for security, as the design's table has it. */
const VERIFIER_PREFERENCE: Readonly<Record<Aspect, readonly string[]>> = {
  correctness: ["claude-code", "codex", "pi"],
  maintainability: ["claude-code", "codex", "pi"],
  security: ["pi", "claude-code", "codex"],
};

/** The pairs that must not share a harness: [checked, author]. */
export const DISTINCT_PAIRS: ReadonlyArray<readonly [Role, Role]> = [
  ["report-checker", "reporter"],
  ["questioner", "reporter"],
  ["answerer", "questioner"],
  ["answer-checker", "answerer"],
  ["answer-checker", "batch-answerer"],
  ...ASPECTS.map((a): readonly [Role, Role] => [verifierRole(a), reviewerRole(a)]),
];

/** What a role asks of its harness beyond which one: either may be absent, which inherits the harness's own. */
export interface RoleSettings {
  model?: string;
  effort?: string;
}

/** A role's `harnesses` entry: a harness id, or the harness with its model and effort. */
export type RoleHarness = string | ({ harness: string } & RoleSettings);

/** The effort levels each harness accepts: `claude --help` (`--effort`), and Codex's `model_reasoning_effort`. */
export const EFFORTS: Readonly<Record<string, readonly string[]>> = {
  "claude-code": ["low", "medium", "high", "xhigh", "max"],
  codex: ["minimal", "low", "medium", "high", "xhigh"],
};

export interface ProfileData {
  name: string;
  description?: string;
  /** `owner/repo` whose pull requests are read. */
  project: string;
  /** The branch pull requests are made against, for `graphloom task new` (default `main`); `--base` overrides it. */
  baseBranch?: string;
  issues?: { owner: string; repo: string };
  environment: { checks: EnvironmentCommand[] };
  report?: { sections?: SectionConfig[]; glossary?: Record<string, string> };
  symbols?: { packs: SymbolPack[] };
  questions?: { excludeRoots?: string[]; similarity?: number; maxCandidates?: number; designDocs?: string[]; principles?: { path: string; ref?: string }; incremental?: boolean };
  metrics?: Partial<MetricsConfig>;
  context?: ContextRef[];
  privateRepos?: string[];
  harnesses?: Partial<Record<Role, RoleHarness>>;
  review?: { fork?: { maxParentTokens?: number }; aspects?: Partial<Record<Aspect, { rules?: RuleEntry[] }>> };
  /** The shared review profile (projectreview.ts), which issue-fix reads too. */
  projectReview?: unknown;
  supervisor?: SupervisorPreference;
  budgets?: GraphBudgetDefaults;
  limits?: Partial<Limits>;
  agent?: { timeoutMs?: number };
}

export interface Profile {
  name: string;
  description?: string;
  project: string;
  /** The branch pull requests are made against (`task new`); `main` unless the profile names another. */
  baseBranch: string;
  owner: string;
  repo: string;
  /** The repository whose issues the project's pull requests fix, when it is not the project itself; its linked issue is read for the report (linkedissue.ts). */
  issues?: { owner: string; repo: string };
  environment: { checks: EnvironmentCommand[] };
  sections: SectionConfig[];
  symbols: SymbolPack[];
  /** `principles`: the repository's design principles file and the ref to read it at (default: the task's base commit), see design §7.5.1. */
  questions: { excludeRoots: string[]; similarity: number; maxCandidates: number; designDocs: string[]; principles?: { path: string; ref?: string }; /** A later head asks only about the code the update changed (design §9.3); `false` asks every question on every head. */ incremental: boolean };
  metrics: MetricsConfig;
  context: ContextRef[];
  privateRepos: string[];
  roles: Record<Role, string>;
  /** The model and effort a role names, for the roles that name one. */
  roleSettings: Partial<Record<Role, RoleSettings>>;
  /**
   * Whether the intake review's checkers run: `harnesses.report-checker` and `harnesses.answer-checker` are optional there, and an
   * absent one means no check (the report's claims and the answers stand unchecked, and are said to). `pr-review` always has both.
   */
  checkers: { report: boolean; answer: boolean };
  supervisorPreference: SupervisorPreference;
  budgets?: GraphBudgetDefaults;
  /**
   * The toolchains the intake review's runs need first on `PATH` (docs/design-toolchains.md §2): name to exact version or `from:<file>`
   * (`{ "go": "from:go.mod" }` reads the target repository's go.mod at the run's base). The graph declares them; the task's own
   * `toolchains:` block overrides them name by name. Without it the bug check (B1) runs on the hub's own Go.
   */
  toolchains?: Record<string, string>;
  limits: Limits;
  agentTimeoutMs?: number;
  /** The review layer's settings (design §8.1). */
  review: ReviewConfig;
  /** The comment settings (design-pr-review-split §7.2): the footer both graphs append, and the intake review's `designPassedNote`. */
  comments: CommentsConfig;
  /** The intake review's loop settings (`loop`, docs/design-pr-triage-loop.md §2), and whether a finished run moves the stage label (`stageLabels`). */
  loop?: ReviewLoop;
  stageLabels: StageLabelsConfig;
  /** The intake review's kind labels (prkind.ts): which question set a pull request gets. */
  kind: PrKindConfig;
  /** `report.glossary` (term to meaning): the maintainer's definitions of the project's own words, for a reader who has never seen the project. */
  glossary: Record<string, string>;
  /** `design.paths`: repository-relative globs of the design documents; a feature pull request linked to one is asked whether it matches the design. */
  design: { paths: string[] };
  /**
   * The shared review profile as the profile states it (projectreview.ts). Its documents are also in `context` and, for the
   * intake review, `questions.designDocs`; its principles are `questions.principles`; its rules are in `review.rules`.
   */
  projectReview: ProjectReview;
}

/** What a profile's `review` says: the base session's token bound for forking, and each aspect's rule entries over the shipped ones. */
export interface ReviewConfig {
  fork: { maxParentTokens: number };
  rules: Record<Aspect, RuleEntry[]>;
  /** Reproducing tests (design §8.2): run in the Docker sandbox, on by default; off makes every behavioral finding unproven. */
  repro: ReproConfig;
}

export interface ReproConfig {
  enabled: boolean;
  /** The most one test's run may take (the cap each run is counted at in the budget). */
  perFindingMs: number;
  /** The most all runs on one head may take, across the three aspects. */
  timeBudgetMs: number;
  /** The longest test file, in bytes. */
  maxTestBytes: number;
}

/** The defaults of `review.repro` (design §8.2). */
export const DEFAULT_REPRO: ReproConfig = { enabled: true, perFindingMs: 3 * 60_000, timeBudgetMs: 30 * 60_000, maxTestBytes: 16 * 1024 };

/** The base session's context beyond which a reviewer is seeded instead of forked (design §8.1). */
export const DEFAULT_MAX_PARENT_TOKENS = 100_000;

/** The sandbox's limits when a profile says nothing: the ones issue-fix's banyandb-ql `bench-gates` already uses (design-code-quality-metrics.md §4). */
export const SANDBOX_LIMITS = { cpus: 4, memory: "8g", pids: 512, tmp: "1g", wallClockMs: 30 * 60_000 } as const;
/** A digest-shaped placeholder, so the limits are checked alone. */
const SANDBOX_PROBE_IMAGE = `probe@sha256:${"0".repeat(64)}`;

export const DEFAULT_LIMITS: Limits = {
  maxFiles: 150,
  maxPatchBytes: 1024 * 1024,
  maxNewSymbols: 200,
  hardMaxFiles: 1000,
  hardMaxPatchBytes: 8 * 1024 * 1024,
  hardMaxNewSymbols: 2000,
  areaMaxBytes: 256 * 1024,
  areaMinBytes: 16 * 1024,
};
export const DEFAULT_SUPERVISOR_PREFERENCE: SupervisorPreference = { harnesses: ["pi", "claude-code", "codex"] };
const HARNESSES: Readonly<Record<string, string>> = { "claude-code": "Claude Code", codex: "Codex", pi: "Pi" };

/** Fields of a later version of pr-review: refused with that reason instead of "unknown". */
const LATER_FIELDS: Readonly<Record<string, string>> = {
  rules: "the review layer",
  checks: "the Checks stage",
};

export class ProfileError extends Error {
  /** The problem without the graph's prefix. */
  readonly detail: string;
  constructor(message: string, graph: ProfileGraph = "pr-review") {
    super(`${graph} profile: ${message}`);
    this.name = "ProfileError";
    this.detail = message;
  }
}

/**
 * Which graph a profile is parsed for (design-pr-review-split §7.2). One operator profile may serve both review graphs: the
 * intake review's parser accepts the keys only `pr-review` reads, without reading or checking them, and refuses any key neither
 * reads. `pr-review` is round 2 (1.x): it accepts the intake review's keys unread the same way.
 */
export type ProfileGraph = "pr-review" | "pr-intake-review";

/** What the intake review's `comments` holds (design-pr-review-split §3.7, §7.2). */
export interface CommentsConfig {
  /** A paragraph appended to every review the graph posts. */
  footer?: string;
  /** A clean round 1 posts one COMMENT review saying the intake review passed (default false: a clean round 1 posts nothing). */
  designPassedNote: boolean;
  /**
   * The intake review's `reportPages` (design-pr-review-graph.md §6.11.1): publish `review.html` to this reports repository and
   * link it in the posted review. Off when absent. `pr-review` accepts it unread.
   */
  reportPages?: ReportPagesConfig;
  /**
   * `pr-review`'s per-aspect posting floor (`comments.floor`, design-pr-review-graph §9.4): a finding is posted on the pull request only
   * when its severity is at or above the floor of its aspect (P0 is the highest; an aspect that names none has the floor P2, so nothing is
   * held back). Below-floor findings are verified as always and stay in the report; the review says how many. `pr-intake-review` accepts it unread.
   */
  floor?: Partial<Record<"correctness" | "maintainability" | "security", "P0" | "P1" | "P2">>;
}

/** Where a review's HTML report is published: a repository whose branch is served by GitHub Pages. */
export interface ReportPagesConfig {
  /** The reports repository, "owner/name". */
  repo: string;
  /** The branch Pages serves (default main). */
  branch?: string;
  /** How many heads of one pull request are kept (default 2, at most 10); older ones are pruned in the publishing commit. */
  keep?: number;
  /** The base of the page URLs when Pages is not at https://<owner>.github.io/<name> (a custom domain). */
  baseUrl?: string;
}

/** The settings `comments.reportPages` takes. */
export function checkReportPages(raw: unknown): ReportPagesConfig | undefined {
  if (raw === undefined) return undefined;
  need(isObject(raw), "comments.reportPages must be an object with a repo");
  const o = raw as Record<string, unknown>;
  onlyKeys(o, "comments.reportPages", ["repo", "branch", "keep", "baseUrl"]);
  need(typeof o.repo === "string" && REPO_NAME.test(o.repo), 'comments.reportPages.repo is required, as "owner/name"');
  need(o.branch === undefined || (typeof o.branch === "string" && BRANCH_NAME.test(o.branch) && !o.branch.includes("..") && !o.branch.endsWith("/")), "comments.reportPages.branch must be a branch name");
  need(o.keep === undefined || (isCount(o.keep) && o.keep <= 10), "comments.reportPages.keep must be a whole number from 1 to 10");
  need(o.baseUrl === undefined || (typeof o.baseUrl === "string" && /^https:\/\/[^\s"'<>]+$/.test(o.baseUrl) && o.baseUrl.length <= 200), "comments.reportPages.baseUrl must be an https URL");
  return { repo: o.repo as string, ...(o.branch !== undefined ? { branch: o.branch as string } : {}), ...(o.keep !== undefined ? { keep: o.keep as number } : {}), ...(o.baseUrl !== undefined ? { baseUrl: (o.baseUrl as string).replace(/\/+$/, "") } : {}) };
}

/** The `comments` keys only `pr-review` reads, which the intake review accepts unread. */
const REVIEW_COMMENT_KEYS: readonly string[] = ["minSeverity", "nits", "maxComments", "suggestions"];
const MAX_FOOTER_CHARS = 1_000;
const FLOOR_ASPECTS: readonly string[] = ["correctness", "maintainability", "security"];
const FLOOR_SEVERITIES: readonly string[] = ["P0", "P1", "P2"];

/** `comments.floor` as the profile states it, or a thrown problem. */
function checkFloor(raw: unknown): CommentsConfig["floor"] {
  if (raw === undefined) return undefined;
  need(isObject(raw), 'comments.floor must be an object such as { "maintainability": "P1" }');
  const f = raw as Record<string, unknown>;
  for (const [aspect, severity] of Object.entries(f)) {
    need(FLOOR_ASPECTS.includes(aspect), `comments.floor.${aspect} is not an aspect; the aspects are ${FLOOR_ASPECTS.join(", ")}`);
    need(typeof severity === "string" && FLOOR_SEVERITIES.includes(severity), `comments.floor.${aspect} must be P0, P1 or P2 (P2 is the default: nothing is held back)`);
  }
  return f as CommentsConfig["floor"];
}
/** The top-level keys only `pr-review` reads, which the intake review accepts unread. */
const REVIEW_ONLY_KEYS: readonly string[] = ["review", "rules", "checks"];
/** What both graphs say of `rounds`, which neither reads after the split (design-pr-review-split §7.2, §8). */
const ROUNDS_GONE = "rounds is gone: a run of pr-intake-review is round 1 (the intake review) and a run of pr-review is round 2 (the PR review); drop rounds and run the graph you want (review-only meant: run pr-review)";

/** `comments` as a graph reads it: `comments.questions` is refused by both, the other graph's keys are accepted unread. */
function checkComments(raw: unknown, graph: ProfileGraph): CommentsConfig {
  if (graph === "pr-review") return checkReviewComments(raw);
  if (raw === undefined) return { designPassedNote: false };
  need(isObject(raw), "comments must be an object");
  const c = raw as Record<string, unknown>;
  need(c.questions === undefined, "comments.questions is not a field: there is no draft, and round 1's open items are always posted");
  onlyKeys(c, "comments", ["footer", "designPassedNote", "reportPages", "floor", ...REVIEW_COMMENT_KEYS]);
  checkFloor(c.floor);
  need(c.designPassedNote === undefined || typeof c.designPassedNote === "boolean", "comments.designPassedNote must be true or false");
  need(c.footer === undefined || (isString(c.footer) && (c.footer as string).length <= MAX_FOOTER_CHARS && !(c.footer as string).includes("<!--")), `comments.footer must be text of at most ${MAX_FOOTER_CHARS} characters, with no HTML comment`);
  const reportPages = checkReportPages(c.reportPages);
  return { designPassedNote: (c.designPassedNote as boolean | undefined) ?? false, ...(c.footer !== undefined ? { footer: c.footer as string } : {}), ...(reportPages !== undefined ? { reportPages } : {}) };
}

/**
 * `pr-review`'s `comments`: the footer is read; `designPassedNote` is the intake review's, accepted unread; `questions` is refused (no
 * Q&A item is drafted); `minSeverity`, `nits`, `maxComments` and `suggestions` belong to a later version and are refused with that reason.
 */
function checkReviewComments(raw: unknown): CommentsConfig {
  if (raw === undefined) return { designPassedNote: false };
  need(isObject(raw), "comments must be an object");
  const c = raw as Record<string, unknown>;
  need(c.questions === undefined, "comments.questions is not a field: no Q&A item is drafted (the intake review, pr-intake-review, posts round 1's items)");
  for (const key of REVIEW_COMMENT_KEYS) need(c[key] === undefined, `comments.${key} is not supported in this version of pr-review`);
  onlyKeys(c, "comments", ["footer", "designPassedNote", "reportPages", "floor"]);
  const floor = checkFloor(c.floor);
  // `reportPages` is the intake review's: checked so a typo is caught, then left unread.
  checkReportPages(c.reportPages);
  need(c.footer === undefined || (isString(c.footer) && (c.footer as string).length <= MAX_FOOTER_CHARS && !(c.footer as string).includes("<!--")), `comments.footer must be text of at most ${MAX_FOOTER_CHARS} characters, with no HTML comment`);
  return { designPassedNote: false, ...(c.footer !== undefined ? { footer: c.footer as string } : {}), ...(floor !== undefined ? { floor } : {}) };
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string" && s.trim() !== "");
const isCount = (v: unknown, min = 1): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= min;
const BRANCH_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const REPO_NAME = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const SECTION_ID = /^[a-z][a-z0-9-]{0,31}$/;
const BUDGET_NAMES: ReadonlySet<string> = new Set(GRAPH_BUDGET_KEYS);

function need(ok: boolean, message: string): void {
  if (!ok) throw new ProfileError(message);
}

function onlyKeys(o: Record<string, unknown>, where: string, allowed: readonly string[]): void {
  for (const key of Object.keys(o)) need(allowed.includes(key), `${where}${where === "" ? "" : "."}${key} is not a field; the fields are ${allowed.join(", ")}`);
}

function checkGlobs(value: unknown, where: string): void {
  need(isStrings(value) && (value as string[]).length > 0, `${where} must be a non-empty list of globs`);
  for (const g of value as string[]) need(!g.startsWith("/") && !g.includes("\u0000") && !g.split("/").includes(".."), `${where} glob ${JSON.stringify(g)} must be repository-relative, without ".."`);
}

function checkCommand(raw: unknown, where: string): void {
  need(isObject(raw), `${where} must be an object`);
  const c = raw as Record<string, unknown>;
  onlyKeys(c, where, ["id", "argv", "timeoutMs"]);
  need(isString(c.id) && /^[A-Za-z0-9_.-]+$/.test(c.id as string), `${where}.id must be a word`);
  need(Array.isArray(c.argv) && c.argv.length > 0 && c.argv.every((a) => typeof a === "string"), `${where}.argv must be a non-empty list of strings`);
  need(c.timeoutMs === undefined || isCount(c.timeoutMs), `${where}.timeoutMs must be a positive integer`);
}

function checkEnvironment(env: unknown): { checks: EnvironmentCommand[] } {
  need(isObject(env), "environment must be an object with checks");
  const e = env as Record<string, unknown>;
  need(e.prepare === undefined, "environment.prepare is refused: preparation would run contributor code in the unconfined worktree");
  need(e.pinnedFiles === undefined, "environment.pinnedFiles is refused: the repository under review is not the repository the profile was written against");
  onlyKeys(e, "environment", ["checks"]);
  need(Array.isArray(e.checks), "environment.checks must be a list");
  const ids = new Set<string>();
  (e.checks as unknown[]).forEach((c, i) => {
    checkCommand(c, `environment.checks[${i}]`);
    const id = (c as { id: string }).id;
    need(!RESERVED_CHECKS.includes(id), `environment.checks[${i}].id ${JSON.stringify(id)} is reserved: the graph adds that check itself`);
    need(!ids.has(id), `environment.checks[${i}].id ${JSON.stringify(id)} is repeated`);
    ids.add(id);
  });
  return { checks: structuredClone(e.checks as EnvironmentCommand[]) };
}

function checkDetector(raw: unknown, where: string): void {
  need(isObject(raw), `${where} must be an object`);
  const d = raw as Record<string, unknown>;
  switch (d.kind) {
    case "paths":
      onlyKeys(d, where, ["kind", "globs", "label"]);
      checkGlobs(d.globs, `${where}.globs`);
      break;
    case "added-line":
      onlyKeys(d, where, ["kind", "pattern", "files", "label"]);
      need(isString(d.pattern), `${where}.pattern must be a regular expression`);
      try {
        new RegExp(d.pattern as string);
      } catch (err) {
        throw new ProfileError(`${where}.pattern is not a regular expression: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (d.files !== undefined) checkGlobs(d.files, `${where}.files`);
      break;
    case "manifest":
      onlyKeys(d, where, ["kind", "files"]);
      checkGlobs(d.files, `${where}.files`);
      break;
    case "removed":
    case "deprecated":
      onlyKeys(d, where, ["kind", "files"]);
      if (d.files !== undefined) checkGlobs(d.files, `${where}.files`);
      break;
    default:
      throw new ProfileError(`${where}.kind must be paths, added-line, manifest, removed or deprecated, got ${JSON.stringify(d.kind)}`);
  }
  need(d.label === undefined || isString(d.label), `${where}.label must be text`);
}

/** The default `design.paths`: where a project keeps the design documents a feature pull request is checked against. */
export const DEFAULT_DESIGN_PATHS: readonly string[] = ["docs/design/**", "design/**", "docs/**/design-*.md", "docs/**/*-design.md"];
const MAX_GLOSSARY_TERMS = 80;

/**
 * `report.glossary`: the maintainer's definitions of the project's own words (term to meaning, one plain sentence each). The reporter and
 * the answerers use them to explain a term to a newcomer, and a term the first page uses is explained with its meaning.
 */
function checkGlossary(raw: unknown): Record<string, string> {
  if (raw === undefined) return {};
  need(isObject(raw), "report.glossary must be an object of term to meaning");
  const g = raw as Record<string, unknown>;
  const keys = Object.keys(g);
  need(keys.length <= MAX_GLOSSARY_TERMS, `report.glossary has ${keys.length} terms, more than ${MAX_GLOSSARY_TERMS}`);
  const out: Record<string, string> = {};
  for (const term of keys) {
    const where = `report.glossary[${JSON.stringify(term)}]`;
    need(term.trim() === term && term.length >= 2 && term.length <= MAX_TERM_CHARS && !/[\n\u0000]/.test(term), `${where}: the term is 2 to ${MAX_TERM_CHARS} characters of one line, without leading or trailing space`);
    const meaning = g[term];
    need(isString(meaning), `${where} must be text`);
    const words = wordCount(meaning as string);
    need(words >= MIN_TERM_WORDS && words <= MAX_TERM_WORDS, `${where} is ${words} words: a meaning is one plain sentence of ${MIN_TERM_WORDS} to ${MAX_TERM_WORDS} words`);
    // "word/word" is a maintainer's way to name two things; where the meaning is shown, `withMeaning` says it in words.
    const plain = plainProblem(where, (meaning as string).replace(/(?<![\w./-])([a-z]+)\/([a-z]+)(?![\w./-])/g, (all, a: string, b: string) => (ROOTS.test(all) ? all : `${a} ${b}`)));
    need(plain === undefined, plain ?? "");
    out[term] = (meaning as string).replace(/\s+/g, " ").trim();
  }
  return out;
}

/** `design.paths`: repository-relative globs of the design documents (default {@link DEFAULT_DESIGN_PATHS}). */
function checkDesign(raw: unknown): { paths: string[] } {
  if (raw === undefined) return { paths: [...DEFAULT_DESIGN_PATHS] };
  need(isObject(raw), "design must be an object");
  const d = raw as Record<string, unknown>;
  onlyKeys(d, "design", ["paths"]);
  if (d.paths === undefined) return { paths: [...DEFAULT_DESIGN_PATHS] };
  need(isStrings(d.paths), "design.paths must be a list of repository-relative globs");
  const paths = d.paths as string[];
  need(paths.every((g) => !g.startsWith("/") && !g.split("/").includes("..") && !/[\n\u0000]/.test(g)), 'design.paths globs are repository-relative, without ".." or empty entries');
  need(paths.join("\n").length <= 2_000, "design.paths is too long: at most 2,000 characters in all");
  return { paths: [...paths] };
}

function checkSections(raw: unknown): SectionConfig[] {
  if (raw === undefined) return [];
  need(isObject(raw), "report must be an object");
  const r = raw as Record<string, unknown>;
  onlyKeys(r, "report", ["sections", "glossary"]);
  if (r.sections === undefined) return [];
  need(Array.isArray(r.sections), "report.sections must be a list");
  const seen = new Set<string>();
  const out: SectionConfig[] = [];
  (r.sections as unknown[]).forEach((entry, i) => {
    const where = `report.sections[${i}]`;
    need(isObject(entry), `${where} must be an object`);
    const s = entry as Record<string, unknown>;
    onlyKeys(s, where, ["id", "title", "meaning", "routing", "detectors", "remove"]);
    need(typeof s.id === "string" && SECTION_ID.test(s.id), `${where}.id must be a lowercase word`);
    const id = s.id as string;
    need(s.remove === undefined, `${where}.remove: no section may be removed; other and claims are required, and the rest are the maintainer's template`);
    need(!seen.has(id), `${where} repeats the section ${id}`);
    seen.add(id);
    need(s.title === undefined || isString(s.title), `${where}.title must be text`);
    need(s.meaning === undefined || isString(s.meaning), `${where}.meaning must be text`);
    if (s.routing !== undefined) checkGlobs(s.routing, `${where}.routing`);
    need(id !== "measurements" || (s.routing === undefined && s.detectors === undefined), `${where}: the measurements section is built from records, not from routing or detectors`);
    if (s.detectors !== undefined) {
      need(Array.isArray(s.detectors), `${where}.detectors must be a list`);
      (s.detectors as unknown[]).forEach((d, j) => checkDetector(d, `${where}.detectors[${j}]`));
    }
    out.push(structuredClone(s) as unknown as SectionConfig);
  });
  return out;
}

function checkSymbols(raw: unknown): SymbolPack[] {
  if (raw === undefined) return [];
  need(isObject(raw), "symbols must be an object");
  const s = raw as Record<string, unknown>;
  onlyKeys(s, "symbols", ["packs"]);
  need(Array.isArray(s.packs), "symbols.packs must be a list");
  return (s.packs as unknown[]).map((p, i) => {
    const where = `symbols.packs[${i}]`;
    need(isObject(p), `${where} must be an object`);
    const o = p as Record<string, unknown>;
    onlyKeys(o, where, ["language", "globs", "definitions", "members", "grep", "testFiles", "testNames"]);
    need(isString(o.language), `${where}.language is required`);
    checkGlobs(o.globs, `${where}.globs`);
    for (const key of ["definitions", "members", "testFiles", "testNames"]) need(o[key] === undefined || isStrings(o[key]), `${where}.${key} must be a list of patterns`);
    need(o.grep === undefined || isString(o.grep), `${where}.grep must be a POSIX extended regular expression`);
    for (const key of ["definitions", "members", "testNames"]) {
      for (const pattern of (o[key] as string[] | undefined) ?? []) {
        let re: RegExp;
        try {
          re = new RegExp(pattern);
        } catch (err) {
          throw new ProfileError(`${where}.${key} pattern ${JSON.stringify(pattern)} is not a regular expression: ${err instanceof Error ? err.message : String(err)}`);
        }
        need(key === "testNames" || /\(\?<name>/.test(pattern), `${where}.${key} pattern ${JSON.stringify(pattern)} must name the symbol with a (?<name>…) group`);
        void re;
      }
    }
    return structuredClone(o) as unknown as SymbolPack;
  });
}

function checkMetrics(raw: unknown, defaults: MetricsConfig): MetricsConfig {
  if (raw === undefined) return defaults;
  need(isObject(raw), "metrics must be an object");
  const m = raw as Record<string, unknown>;
  onlyKeys(m, "metrics", ["generated", "coverage", "mutation", "sandbox", "go", "typescript"]);
  for (const key of ["go", "typescript"]) {
    if (m[key] === undefined) continue;
    need(isObject(m[key]), `metrics.${key} must be an object`);
    const lang = m[key] as Record<string, unknown>;
    onlyKeys(lang, `metrics.${key}`, ["files"]);
    if (lang.files !== undefined) checkGlobs(lang.files, `metrics.${key}.files`);
  }
  need(m.generated === undefined || isStrings(m.generated), "metrics.generated must be a list of globs");
  need(m.coverage === undefined || typeof m.coverage === "boolean", "metrics.coverage must be true or false");
  let mutation = defaults.mutation;
  if (m.mutation !== undefined) {
    need(isObject(m.mutation), "metrics.mutation must be an object");
    const mu = m.mutation as Record<string, unknown>;
    onlyKeys(mu, "metrics.mutation", ["enabled", "timeBudgetMs"]);
    need(mu.enabled === undefined || typeof mu.enabled === "boolean", "metrics.mutation.enabled must be true or false");
    need(mu.timeBudgetMs === undefined || isCount(mu.timeBudgetMs), "metrics.mutation.timeBudgetMs must be a positive integer");
    mutation = { enabled: (mu.enabled as boolean | undefined) ?? true, ...(mu.timeBudgetMs !== undefined ? { timeBudgetMs: mu.timeBudgetMs as number } : {}) };
  }
  const sandbox = checkSandbox(m.sandbox);
  const files: MetricsConfig["files"] = {};
  for (const key of ["go", "typescript"] as const) {
    const lang = m[key] as { files?: string[] } | undefined;
    if (lang?.files !== undefined) files[key] = [...lang.files];
  }
  return {
    generated: (m.generated as string[] | undefined) ?? defaults.generated,
    coverage: (m.coverage as boolean | undefined) ?? defaults.coverage,
    mutation,
    files,
    ...(sandbox !== undefined ? { sandbox } : {}),
  };
}

/**
 * `metrics.sandbox`: per language (`go`, `typescript`), the image (pinned by digest, a tag is refused) and the
 * limits, each checked by the SDK's own docker-confinement rules so that what a profile accepts is what a job runs.
 */
function checkSandbox(raw: unknown): MetricsConfig["sandbox"] {
  if (raw === undefined) return undefined;
  need(isObject(raw), "metrics.sandbox must be an object of per-language sandbox settings");
  const out: NonNullable<MetricsConfig["sandbox"]> = {};
  for (const [language, value] of Object.entries(raw as Record<string, unknown>)) {
    const where = `metrics.sandbox.${language}`;
    need(language === "go" || language === "typescript", `${where} is not a language with a sandbox; the languages are go and typescript`);
    need(isObject(value), `${where} must be an object`);
    const v = value as Record<string, unknown>;
    onlyKeys(v, where, ["image", "cpus", "memory", "pids", "tmp", "wallClockMs", "readOnly", "setup", "buildTags", "ginkgoLabelFilter"]);
    const { readOnly, setup, buildTags, ginkgoLabelFilter, ...limits } = v;
    const problem = confinementProblem({ kind: "docker", writable: [], readOnly: [], env: {}, ...SANDBOX_LIMITS, image: SANDBOX_PROBE_IMAGE, ...limits });
    need(problem === undefined, `${where}.${(problem ?? "").replace(/^confinement\./, "")}`);
    const config = structuredClone(limits) as SandboxConfig;
    if (readOnly !== undefined) config.readOnly = checkMounts(readOnly, `${where}.readOnly`);
    if (setup !== undefined) {
      need(language === "go", `${where}.setup: sandboxed setup is supported for go only in this version`);
      config.setup = checkSetup(setup, `${where}.setup`);
    }
    if (buildTags !== undefined) {
      need(language === "go", `${where}.buildTags: build tags are supported for go only`);
      config.buildTags = checkBuildTags(buildTags, `${where}.buildTags`);
    }
    if (ginkgoLabelFilter !== undefined) {
      need(language === "go", `${where}.ginkgoLabelFilter: a Ginkgo label filter is supported for go only`);
      need(typeof ginkgoLabelFilter === "string" && ginkgoLabelFilter.trim() !== "" && ginkgoLabelFilter.length <= MAX_GINKGO_LABEL_FILTER_CHARS && GINKGO_LABEL_FILTER.test(ginkgoLabelFilter), `${where}.ginkgoLabelFilter must be a non-empty string of at most ${MAX_GINKGO_LABEL_FILTER_CHARS} characters matching ${GINKGO_LABEL_FILTER.source}`);
      config.ginkgoLabelFilter = ginkgoLabelFilter as string;
    }
    out[language as "go" | "typescript"] = config;
  }
  return out;
}

/**
 * `metrics.sandbox.<language>.readOnly`: host directories the container sees read-only. A path is absolute or `~/…`
 * (the operator's home, expanded on the host when the sandbox is probed), has no `..` and none of `: ,` or a line
 * break, and is never `/`. That it exists is checked when the sandbox is probed, and that it is not inside the
 * checkout when the job is prepared.
 */
function checkMounts(raw: unknown, where: string): SandboxMount[] {
  need(Array.isArray(raw) && raw.length <= MAX_MOUNTS, `${where} must be a list of at most ${MAX_MOUNTS} {name, path} mounts`);
  const seen = new Set<string>();
  return (raw as unknown[]).map((entry, i) => {
    const at = `${where}[${i}]`;
    need(isObject(entry), `${at} must be an object {name, path}`);
    const e = entry as Record<string, unknown>;
    onlyKeys(e, at, ["name", "path"]);
    need(typeof e.name === "string" && MOUNT_NAME.test(e.name), `${at}.name must match ${MOUNT_NAME.source}`);
    need(!seen.has(e.name as string), `${at}.name ${JSON.stringify(e.name)} is used twice`);
    seen.add(e.name as string);
    const p = e.path;
    need(typeof p === "string" && p.length <= 1_024, `${at}.path must be a path`);
    const path = p as string;
    need(path.startsWith("/") || path.startsWith("~/"), `${at}.path ${JSON.stringify(path)} must be absolute or start with ~/ (a relative path would name the pull request's checkout)`);
    need(!/[:,\n\r\0]/.test(path), `${at}.path must not contain : , or a line break`);
    need(!path.split("/").includes(".."), `${at}.path must not contain ..`);
    need(path.replace(/\/+$/, "") !== "" && path !== "~/", `${at}.path must not be the filesystem root or the whole home`);
    return { name: e.name as string, path };
  });
}

/** `metrics.sandbox.go.buildTags`: Go build tag identifiers, each `[A-Za-z0-9_.]+`, none twice, at most `MAX_BUILD_TAGS`. */
function checkBuildTags(raw: unknown, where: string): string[] {
  need(Array.isArray(raw) && raw.length > 0 && raw.length <= MAX_BUILD_TAGS, `${where} must be a list of 1 to ${MAX_BUILD_TAGS} build tags`);
  const seen = new Set<string>();
  return (raw as unknown[]).map((tag, i) => {
    need(typeof tag === "string" && BUILD_TAG.test(tag) && tag.length <= 64, `${where}[${i}] must be a Go build tag matching ${BUILD_TAG.source} (at most 64 characters)`);
    need(!seen.has(tag as string), `${where}[${i}] ${JSON.stringify(tag)} is used twice`);
    seen.add(tag as string);
    return tag as string;
  });
}

/** `metrics.sandbox.go.setup`: commands run in the container, in the checkout, before the tests, in order. */
function checkSetup(raw: unknown, where: string): SandboxSetupStep[] {
  need(Array.isArray(raw) && raw.length > 0 && raw.length <= MAX_SETUP_STEPS, `${where} must be a list of 1 to ${MAX_SETUP_STEPS} {id, argv} commands`);
  const seen = new Set<string>();
  return (raw as unknown[]).map((entry, i) => {
    const at = `${where}[${i}]`;
    need(isObject(entry), `${at} must be an object {id, argv}`);
    const e = entry as Record<string, unknown>;
    onlyKeys(e, at, ["id", "argv"]);
    need(typeof e.id === "string" && MOUNT_NAME.test(e.id), `${at}.id must match ${MOUNT_NAME.source}`);
    need(!seen.has(e.id as string), `${at}.id ${JSON.stringify(e.id)} is used twice`);
    seen.add(e.id as string);
    need(Array.isArray(e.argv) && e.argv.length > 0 && e.argv.length <= 32 && e.argv.every((a) => typeof a === "string" && a.length <= MAX_SETUP_ARG_CHARS && !a.includes("\0")), `${at}.argv must be a list of 1 to 32 strings of at most ${MAX_SETUP_ARG_CHARS} characters`);
    need((e.argv as string[])[0] !== "", `${at}.argv needs a program`);
    return { id: e.id as string, argv: [...(e.argv as string[])] };
  });
}

function checkContext(raw: unknown): ContextRef[] {
  if (raw === undefined) return [];
  need(Array.isArray(raw), "context must be a list of documents");
  return (raw as unknown[]).map((entry, i) => {
    const where = `context[${i}]`;
    need(isObject(entry), `${where} must be an object`);
    const d = entry as Record<string, unknown>;
    onlyKeys(d, where, ["repo", "path", "ref"]);
    need(isString(d.path) && !(d.path as string).split("/").some((p) => p === "" || p === "." || p === ".."), `${where}.path must be repository-relative, without "..", "." or empty segments`);
    need(d.repo === undefined || (typeof d.repo === "string" && REPO_NAME.test(d.repo)), `${where}.repo must be "owner/name"`);
    need(d.ref === undefined || (isString(d.ref) && d.repo !== undefined), `${where}.ref applies only to a document from another repository (set repo)`);
    return structuredClone(d) as unknown as ContextRef;
  });
}

/** Names and exact versions (or `from:<file>`) only: which names a machine can provide, and where, is the operator's toolchains config. */
function checkToolchains(raw: unknown): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  need(isObject(raw), 'toolchains must be an object of toolchain name to exact version, such as { "go": "from:go.mod" }');
  const entries = Object.entries(raw as Record<string, unknown>);
  need(entries.length > 0 && entries.length <= MAX_GRAPH_TOOLCHAINS, `toolchains names 1 to ${MAX_GRAPH_TOOLCHAINS} toolchains`);
  for (const [name, version] of entries) {
    need(TOOLCHAIN_NAME.test(name), `toolchains: ${JSON.stringify(name)} is not a toolchain name (lower-case letters, digits and -)`);
    need(isToolchainDeclaration(version), `toolchains.${name} must be an exact version such as "1.27.4", or "from:<file>" naming the repository file that holds it, such as "from:go.mod"`);
  }
  return Object.fromEntries(entries as Array<[string, string]>);
}

function checkBudgets(raw: unknown): GraphBudgetDefaults | undefined {
  if (raw === undefined) return undefined;
  need(isObject(raw), "budgets must be an object");
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    need(BUDGET_NAMES.has(key), `budgets.${key} is not a budget; budgets are ${GRAPH_BUDGET_KEYS.join(", ")}`);
    need(isCount(value), `budgets.${key} must be a positive integer`);
  }
  return structuredClone(raw) as GraphBudgetDefaults;
}

function checkSupervisor(raw: unknown): SupervisorPreference {
  if (raw === undefined) return structuredClone(DEFAULT_SUPERVISOR_PREFERENCE);
  need(isObject(raw), "supervisor must be an object");
  const s = raw as Record<string, unknown>;
  onlyKeys(s, "supervisor", ["harnesses", "models", "required"]);
  const known: readonly string[] = SUPERVISOR_HARNESSES;
  need(isStrings(s.harnesses) && (s.harnesses as string[]).length > 0, "supervisor.harnesses must be a non-empty list");
  for (const h of s.harnesses as string[]) need(known.includes(h), `supervisor.harnesses: ${JSON.stringify(h)} is not one of ${known.join(", ")}`);
  need(new Set(s.harnesses as string[]).size === (s.harnesses as string[]).length, "supervisor.harnesses must not repeat a harness");
  if (s.models !== undefined) {
    need(isObject(s.models), "supervisor.models must be an object of model lists by harness");
    for (const [h, list] of Object.entries(s.models as Record<string, unknown>)) {
      need(known.includes(h), `supervisor.models.${h} is not one of ${known.join(", ")}`);
      need(isStrings(list), `supervisor.models.${h} must be a list of model names`);
    }
  }
  need(s.required === undefined || typeof s.required === "boolean", "supervisor.required must be true or false");
  return structuredClone(s) as unknown as SupervisorPreference;
}

function checkRoles(raw: unknown, graph: ProfileGraph = "pr-review"): { roles: Record<Role, string>; settings: Partial<Record<Role, RoleSettings>>; checkers: { report: boolean; answer: boolean } } {
  need(raw === undefined || isObject(raw), "harnesses must be an object");
  // Each graph accepts the other's roles unread (design-pr-review-split §7.2): the intake review has no reviewer or verifier, and
  // pr-review no questioner or answerer. Those roles keep the defaults below and take part in no check.
  const unread = new Set<string>(graph === "pr-review" ? DESIGN_ROLES : ROLES.filter((r) => r.startsWith("reviewer-") || r.startsWith("verifier-")));
  const h = Object.fromEntries(Object.entries((raw ?? {}) as Record<string, unknown>).filter(([k]) => !unread.has(k)));
  for (const key of Object.keys(h)) need((ROLES as readonly string[]).includes(key), `harnesses.${key} is not a role; the roles of this version are ${ROLES.join(", ")}`);
  const roles = { ...DEFAULT_ROLES };
  const settings: Partial<Record<Role, RoleSettings>> = {};
  for (const role of ROLES) {
    const v = h[role];
    if (v === undefined) continue;
    if (isObject(v)) {
      onlyKeys(v, `harnesses.${role}`, ["harness", "model", "effort"]);
      need(typeof v.harness === "string" && EFFORTS[v.harness] !== undefined, `harnesses.${role}.harness must be one of ${Object.keys(EFFORTS).join(", ")}`);
      const harness = v.harness as string;
      need(v.model === undefined || (typeof v.model === "string" && v.model.trim() !== "" && !/[\u0000-\u001f]/.test(v.model)), `harnesses.${role}.model must be a model name`);
      const efforts = EFFORTS[harness]!;
      need(v.effort === undefined || (typeof v.effort === "string" && efforts.includes(v.effort)), `harnesses.${role}.effort must be one of ${efforts.join(", ")} for ${harness}`);
      roles[role] = harness;
      if (v.model !== undefined || v.effort !== undefined) settings[role] = { ...(v.model !== undefined ? { model: v.model as string } : {}), ...(v.effort !== undefined ? { effort: v.effort as string } : {}) };
      continue;
    }
    need(typeof v === "string" && HARNESSES[v] !== undefined, `harnesses.${role} must be one of ${Object.keys(HARNESSES).join(", ")}, or an object with harness (claude-code or codex), model and effort`);
    roles[role] = v as string;
  }
  // The optional diagrammer (the diagram job, design §6.10) falls back the same way. No claim is left for a checker to judge after it: its drawings are checked by code.
  if (h.diagrammer === undefined) {
    roles.diagrammer = roles.reporter;
    if (settings.reporter !== undefined) settings.diagrammer = { ...settings.reporter };
  }
  // The optional batch-answerer (the answer batches of large mode, design §7.6) falls back the same way, to the answerer's harness, model and effort.
  if (h["batch-answerer"] === undefined) {
    roles["batch-answerer"] = roles.answerer;
    if (settings.answerer !== undefined) settings["batch-answerer"] = { ...settings.answerer };
  }
  // A reviewer runs on Claude Code unless the profile names another (design-pr-review-split §7.2): the constraint that it share the
  // answerer's harness went with the answerer.
  // A verifier takes the first harness of its preference that is not its reviewer's.
  for (const a of ASPECTS) {
    const v = verifierRole(a);
    if (h[v] === undefined) roles[v] = VERIFIER_PREFERENCE[a].find((x) => x !== roles[reviewerRole(a)])!;
  }
  // The maintainer opens the answerer's session (design §13.1), and a Pi session has no interactive restore.
  if (graph === "pr-intake-review") {
    need(roles.answerer !== "pi", 'harnesses.answerer must be claude-code or codex: a Pi session cannot be opened by the maintainer, so the review layer could not continue from it');
  }
  // The intake review's two checkers are optional: absent, nothing is checked and no distinctness is owed.
  const checkers = graph === "pr-intake-review" ? { report: h["report-checker"] !== undefined, answer: h["answer-checker"] !== undefined } : { report: true, answer: true };
  for (const [checked, author] of DISTINCT_PAIRS) {
    if (unread.has(checked) || unread.has(author)) continue;
    // The questioner and the batch-answerer are gone from the intake review (0.5.0, 0.6.0): a profile that names them keeps working, unread.
    if (graph === "pr-intake-review" && (["questioner", "batch-answerer"] as Role[]).some((r) => r === checked || r === author)) continue;
    if (graph === "pr-intake-review" && ((checked === "report-checker" && !checkers.report) || (checked === "answer-checker" && !checkers.answer))) continue;
    need(roles[checked] !== roles[author], `harnesses.${checked} must differ from harnesses.${author} (both are ${roles[checked]}): an artifact is checked on a harness other than its author's`);
  }
  return { roles, settings, checkers };
}

function checkReview(raw: unknown): ReviewConfig {
  const rules = Object.fromEntries(ASPECTS.map((a) => [a, [] as RuleEntry[]])) as Record<Aspect, RuleEntry[]>;
  const out: ReviewConfig = { fork: { maxParentTokens: DEFAULT_MAX_PARENT_TOKENS }, rules, repro: { ...DEFAULT_REPRO } };
  if (raw === undefined) return out;
  need(isObject(raw), "review must be an object");
  const r = raw as Record<string, unknown>;
  onlyKeys(r, "review", ["fork", "aspects", "repro"]);
  if (r.repro !== undefined) {
    need(isObject(r.repro), "review.repro must be an object");
    const rp = r.repro as Record<string, unknown>;
    onlyKeys(rp, "review.repro", ["enabled", "perFindingMs", "timeBudgetMs", "maxTestBytes"]);
    need(rp.enabled === undefined || typeof rp.enabled === "boolean", "review.repro.enabled must be true or false");
    need(rp.perFindingMs === undefined || (isCount(rp.perFindingMs) && (rp.perFindingMs as number) >= 10_000 && (rp.perFindingMs as number) <= 60 * 60_000), "review.repro.perFindingMs must be between 10,000 and 3,600,000");
    need(rp.timeBudgetMs === undefined || (isCount(rp.timeBudgetMs) && (rp.timeBudgetMs as number) <= 6 * 60 * 60_000), "review.repro.timeBudgetMs must be a positive number of at most 21,600,000");
    need(rp.maxTestBytes === undefined || (isCount(rp.maxTestBytes) && (rp.maxTestBytes as number) <= 64 * 1024), "review.repro.maxTestBytes must be a positive integer of at most 65,536");
    out.repro = {
      enabled: (rp.enabled as boolean | undefined) ?? DEFAULT_REPRO.enabled,
      perFindingMs: (rp.perFindingMs as number | undefined) ?? DEFAULT_REPRO.perFindingMs,
      timeBudgetMs: (rp.timeBudgetMs as number | undefined) ?? DEFAULT_REPRO.timeBudgetMs,
      maxTestBytes: (rp.maxTestBytes as number | undefined) ?? DEFAULT_REPRO.maxTestBytes,
    };
  }
  if (r.fork !== undefined) {
    need(isObject(r.fork), "review.fork must be an object");
    onlyKeys(r.fork as Record<string, unknown>, "review.fork", ["maxParentTokens"]);
    const t = (r.fork as Record<string, unknown>).maxParentTokens;
    need(t === undefined || (isCount(t) && (t as number) <= 10_000_000), "review.fork.maxParentTokens must be a positive integer");
    if (t !== undefined) out.fork.maxParentTokens = t as number;
  }
  if (r.aspects !== undefined) {
    need(isObject(r.aspects), "review.aspects must be an object");
    for (const [name, v] of Object.entries(r.aspects as Record<string, unknown>)) {
      need(isAspect(name), `review.aspects.${name} is not an aspect; the aspects are ${ASPECTS.join(", ")}`);
      need(isObject(v), `review.aspects.${name} must be an object`);
      onlyKeys(v as Record<string, unknown>, `review.aspects.${name}`, ["rules"]);
      const list = (v as Record<string, unknown>).rules;
      if (list === undefined) continue;
      rules[name as Aspect].push(...checkRuleEntries(list, `review.aspects.${name}.rules`));
    }
  }
  return out;
}

/** The profile the task's config holds, checked, or a ProfileError naming the first problem. */
export function parseProfile(config: unknown, graph: ProfileGraph = "pr-review"): Profile {
  try {
    return parseFor(config, graph);
  } catch (err) {
    if (err instanceof ProjectReviewError) throw new ProfileError(err.message, graph);
    if (err instanceof ProfileError && graph !== "pr-review") throw new ProfileError(err.detail, graph);
    throw err;
  }
}

/** The keys of `o` other than `drop`. */
const without = (o: unknown, drop: readonly string[]): unknown => (isObject(o) ? Object.fromEntries(Object.entries(o).filter(([k]) => !drop.includes(k))) : o);

function parseFor(config: unknown, graph: ProfileGraph): Profile {
  const design = graph === "pr-intake-review";
  if (config === undefined) throw new ProfileError("the task names no profile: set config: to a profile JSON file in the task file");
  need(isObject(config), "the config must be a JSON object");
  // A profile set gives each graph its own entry, with the set's shared review profile.
  const p = profileFor(config, graph) as Record<string, unknown>;
  need(p.rounds === undefined, ROUNDS_GONE);
  for (const key of design ? [] : Object.keys(p)) {
    if (LATER_FIELDS[key] !== undefined) throw new ProfileError(`${key} is not supported in this version: it belongs to ${LATER_FIELDS[key]}`);
  }
  const common = ["name", "description", "project", "baseBranch", "issues", "environment", "report", "symbols", "questions", "metrics", "context", "projectReview", "privateRepos", "harnesses", "supervisor", "budgets", "limits", "agent", "loop", "stageLabels", "kind", "design"];
  const toolchainsKey = design ? ["toolchains"] : [];
  onlyKeys(p, "", design ? [...common, "comments", ...toolchainsKey, ...REVIEW_ONLY_KEYS] : [...common, "comments", "review"]);
  need(isString(p.name), "name is required");
  need(typeof p.description === "undefined" || isString(p.description), "description must be text");
  need(typeof p.project === "string" && REPO_NAME.test(p.project), 'project is required, as "owner/name"');
  const [owner, repo] = (p.project as string).split("/") as [string, string];
  need(p.baseBranch === undefined || (typeof p.baseBranch === "string" && BRANCH_NAME.test(p.baseBranch) && !(p.baseBranch as string).includes("..") && !(p.baseBranch as string).endsWith("/") && !(p.baseBranch as string).endsWith(".lock")), "baseBranch must be a branch name");
  if (p.issues !== undefined) {
    need(isObject(p.issues), "issues must be an object");
    onlyKeys(p.issues as Record<string, unknown>, "issues", ["owner", "repo"]);
    need(isString((p.issues as Record<string, unknown>).owner) && isString((p.issues as Record<string, unknown>).repo), "issues needs owner and repo");
  }
  const environment = checkEnvironment(p.environment);
  const sections = checkSections(p.report);
  const glossary = checkGlossary(isObject(p.report) ? (p.report as Record<string, unknown>).glossary : undefined);
  const designConfig = checkDesign(p.design);
  const symbols = checkSymbols(p.symbols);
  let questions: Profile["questions"] = { excludeRoots: [], similarity: 0.5, maxCandidates: 5, designDocs: [], incremental: true };
  if (p.questions !== undefined) {
    need(isObject(p.questions), "questions must be an object");
    const q = p.questions as Record<string, unknown>;
    onlyKeys(q, "questions", ["excludeRoots", "similarity", "maxCandidates", "designDocs", "principles", "incremental"]);
    // questions.designDocs and questions.incremental are the intake review's: pr-review accepts them unread.
    need(!design || q.incremental === undefined || typeof q.incremental === "boolean", "questions.incremental must be true or false");
    need(q.excludeRoots === undefined || isStrings(q.excludeRoots), "questions.excludeRoots must be a list of paths");
    // They travel in one argument of each search command, which a command allows 4,096 characters.
    need(q.excludeRoots === undefined || (q.excludeRoots as string[]).join("\n").length <= 3_000, "questions.excludeRoots is too long: at most 3,000 characters in all");
    need(design || q.similarity === undefined || (typeof q.similarity === "number" && q.similarity > 0 && q.similarity <= 1), "questions.similarity must be a number above 0 and at most 1");
    need(design || q.maxCandidates === undefined || isCount(q.maxCandidates), "questions.maxCandidates must be a positive integer");
    need(!design || q.designDocs === undefined || isStrings(q.designDocs), "questions.designDocs must be a list of repository-relative globs");
    need(!design || q.designDocs === undefined || (q.designDocs as string[]).every((g) => g.trim() !== "" && !g.startsWith("/") && !g.split("/").includes("..") && !/[\n\u0000]/.test(g)), "questions.designDocs globs are repository-relative, without \"..\" or empty entries");
    need(!design || q.designDocs === undefined || (q.designDocs as string[]).join("\n").length <= 3_000, "questions.designDocs is too long: at most 3,000 characters in all");
    let principles: { path: string; ref?: string } | undefined;
    if (q.principles !== undefined) {
      need(isObject(q.principles), "questions.principles must be an object with a path and an optional ref");
      const pr = q.principles as Record<string, unknown>;
      onlyKeys(pr, "questions.principles", ["path", "ref"]);
      need(isString(pr.path) && (pr.path as string).endsWith(".md") && !(pr.path as string).startsWith("/") && !(pr.path as string).split("/").some((x) => x === ".." || x === "") && !/[\n\u0000]/.test(pr.path as string), "questions.principles.path must be a repository-relative path to a .md file, without \"..\"");
      need(pr.ref === undefined || (isString(pr.ref) && (pr.ref as string).length <= 200 && /^[A-Za-z0-9._/-]+$/.test(pr.ref as string) && !(pr.ref as string).startsWith("-") && !(pr.ref as string).includes("..")), "questions.principles.ref must be a git ref name (letters, digits, . _ / -; at most 200 characters)");
      principles = { path: pr.path as string, ...(pr.ref !== undefined ? { ref: pr.ref as string } : {}) };
    }
    questions = { excludeRoots: (q.excludeRoots as string[] | undefined) ?? [], similarity: design ? 0.5 : ((q.similarity as number | undefined) ?? 0.5), maxCandidates: design ? 5 : ((q.maxCandidates as number | undefined) ?? 5), designDocs: design ? ((q.designDocs as string[] | undefined) ?? []) : [], incremental: design ? ((q.incremental as boolean | undefined) ?? true) : true, ...(principles !== undefined ? { principles } : {}) };
  }
  // The intake review measures statically only (design-pr-review-split §3.4): coverage, mutation and the sandbox are pr-review keys, accepted unread.
  const metrics: MetricsConfig = design ? { ...checkMetrics(without(p.metrics, ["coverage", "mutation", "sandbox"]), { generated: [], coverage: false, mutation: { enabled: false }, files: {} }), coverage: false, mutation: { enabled: false }, staticOnly: true } : checkMetrics(p.metrics, { generated: [], coverage: true, mutation: { enabled: true }, files: {} });
  const shared = parseProjectReview(p.projectReview);
  // The shared section's documents join the graph's own; its principles file stands for questions.principles, never beside it.
  need(questions.principles === undefined || shared.principles === undefined, "questions.principles and projectReview.principles both name a principles file: name it once, in projectReview");
  questions = { ...questions, ...(shared.principles !== undefined ? { principles: { ...shared.principles } } : {}), designDocs: design ? [...new Set([...questions.designDocs, ...shared.designDocs])] : [] };
  const context = mergeDocuments(checkContext(p.context), shared.context);
  need(p.privateRepos === undefined || (isStrings(p.privateRepos) && (p.privateRepos as string[]).every((r) => REPO_NAME.test(r))), 'privateRepos must be a list of "owner/name"');
  const { roles, settings: roleSettings, checkers } = checkRoles(p.harnesses, graph);
  const own = checkReview(design ? undefined : p.review);
  // The intake review accepts the rules unread, as it does review.aspects.
  const review: ReviewConfig = design ? own : { ...own, rules: mergeRules(shared.rules, own.rules) };
  const comments = checkComments(p.comments, graph);
  const loopParsed = parseReviewLoop(p.loop);
  need(loopParsed === undefined || !("problem" in loopParsed), loopParsed !== undefined && "problem" in loopParsed ? loopParsed.problem : "");
  const stageLabels = parseStageLabels(p.stageLabels);
  need(!("problem" in stageLabels), "problem" in stageLabels ? stageLabels.problem : "");
  const kindParsed = parsePrKind(p.kind);
  need(!("problem" in kindParsed), "problem" in kindParsed ? kindParsed.problem : "");
  const budgets = checkBudgets(p.budgets);
  const toolchains = checkToolchains(p.toolchains);
  const supervisorPreference = checkSupervisor(p.supervisor);
  let limits = { ...DEFAULT_LIMITS };
  if (p.limits !== undefined) {
    need(isObject(p.limits), "limits must be an object");
    const l = p.limits as Record<string, unknown>;
    onlyKeys(l, "limits", Object.keys(DEFAULT_LIMITS));
    for (const key of Object.keys(l)) need(isCount(l[key]), `limits.${key} must be a positive integer`);
    limits = { ...limits, ...(l as Partial<Limits>) };
    for (const key of ["maxFiles", "maxPatchBytes", "maxNewSymbols"] as const) {
      const hard = `hardM${key.slice(1)}` as "hardMaxFiles" | "hardMaxPatchBytes" | "hardMaxNewSymbols";
      need(limits[key] <= limits[hard], `limits.${key} (${limits[key]}) must not exceed limits.${hard} (${limits[hard]})`);
    }
    need(limits.areaMinBytes <= limits.areaMaxBytes, `limits.areaMinBytes (${limits.areaMinBytes}) must not exceed limits.areaMaxBytes (${limits.areaMaxBytes})`);
  }
  let agentTimeoutMs: number | undefined;
  if (p.agent !== undefined) {
    need(isObject(p.agent), "agent must be an object");
    const a = p.agent as Record<string, unknown>;
    onlyKeys(a, "agent", ["timeoutMs"]);
    need(a.timeoutMs === undefined || (isCount(a.timeoutMs) && (a.timeoutMs as number) <= MAX_JOB_TIMEOUT_MS), `agent.timeoutMs must be a positive integer of at most ${MAX_JOB_TIMEOUT_MS} (one day)`);
    agentTimeoutMs = a.timeoutMs as number | undefined;
  }
  return {
    name: p.name as string,
    ...(p.description !== undefined ? { description: p.description as string } : {}),
    project: p.project as string,
    baseBranch: (p.baseBranch as string | undefined) ?? "main",
    owner,
    repo,
    ...(p.issues !== undefined ? { issues: p.issues as { owner: string; repo: string } } : {}),
    environment,
    sections,
    symbols,
    questions,
    metrics,
    context,
    privateRepos: (p.privateRepos as string[] | undefined) ?? [],
    roles,
    roleSettings,
    checkers,
    supervisorPreference,
    ...(budgets !== undefined ? { budgets } : {}),
    ...(toolchains !== undefined ? { toolchains } : {}),
    limits,
    ...(agentTimeoutMs !== undefined ? { agentTimeoutMs } : {}),
    review,
    comments,
    ...(loopParsed !== undefined && !("problem" in loopParsed) ? { loop: loopParsed } : {}),
    stageLabels: stageLabels as StageLabelsConfig,
    kind: kindParsed as PrKindConfig,
    glossary,
    design: designConfig,
    projectReview: shared,
  };
}

/** A harness id as people read it. */
export function harnessName(harness: string): string {
  return HARNESSES[harness] ?? harness;
}
