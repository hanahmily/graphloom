// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The CI triage classifier (docs/design-pr-maintain.md §18.1): whether one failed job of a pull request's head failed
 * because of the pull request (related) or because of its environment or a known flaky test (unrelated). A pure function
 * over what the run read (the job, its step list, the log, the pull request's files, optionally the base branch's recent
 * failure): no model, no clock, no I/O. Its signature table is `SIGNATURES` below, in the order it is tried, and every row
 * has a fixture test built from a scrubbed log tail (`test/triage.test.ts`).
 *
 * The one rule above every row: an environment signature never overrides a real failure in the job's own work. A log that
 * holds an assertion, a compile error or a lint error is judged by the own-work rows only, however many network lines it also
 * holds. Ambiguity, an unreadable log and an unreadable file list resolve to **related**, the side where the author sees it.
 */
import { createHash } from "node:crypto";

export type Verdict = "related" | "unrelated";

/** The rows of the classifier, by id. Each is documented where it is matched. */
export type RowId =
  | "link-real"
  | "link-transient"
  | "dependency-download"
  | "registry-pull"
  | "runner-lost"
  | "setup-timeout"
  | "never-started"
  | "base-failure"
  | "touched-failure"
  | "untouched-package"
  | "ambiguous";

export interface JobStep {
  name: string;
  conclusion: string | null;
}

/** One failed job, as `list-jobs` and `get-job-log` read it. `log` undefined: the log could not be read (expired, a failed read). */
export interface FailedJob {
  workflow: string;
  /** The workflow file's path, `.github/workflows/<file>.yml`, when GitHub named it. */
  workflowPath: string | null;
  job: string;
  conclusion: string;
  steps: JobStep[];
  log: string | undefined;
}

/** A file of the pull request, with its patch when GitHub gave one. */
export interface ChangedFile {
  path: string;
  status: string | null;
  patch: string | null;
  patchOmitted: boolean;
}

export interface PullFiles {
  files: ChangedFile[];
  /** Every file of the pull request was read, with its patch where GitHub renders one. */
  complete: boolean;
}

/** What the base branch's recent failed run of the same workflow showed: the tests that failed there. */
export interface BaseFailure {
  failedTests: string[];
}

export interface JobVerdict {
  verdict: Verdict;
  row: RowId;
  reason: string;
  /** 12 hex: the job's name, failing step, failing test and first error line, normalised (§18.1). */
  fingerprint: string;
  /** The classifier needs the base branch's failure for this job to decide; the caller reads it and asks again. */
  needsBase?: true;
}

const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;
const STAMP = /^\d{4}-\d\d-\d\dT[\d:.]+Z\s?/;
const URL_RE = /https?:\/\/[^\s|)>"'\]]+/g;

/** A log as lines: ANSI and the runner's timestamp prefix removed. */
export function logLines(log: string): string[] {
  return log
    .replace(ANSI, "")
    .split(/\r?\n/)
    .map((l) => l.replace(STAMP, "").replace(/^##\[error\]/, ""))
    .map((l) => l.trimEnd());
}

// ---------------------------------------------------------------------------
// The job's own work: an assertion, a compile error, a lint error. Judged by its own rows; never overridden.

export interface OwnWork {
  kinds: string[];
  /** Failing test names (Go `--- FAIL: TestX`, pytest `FAILED path::name`, jest `● suite › name`). */
  tests: string[];
  /** Where it failed: a file path, or a Go package's import path. */
  locations: string[];
  firstLine: string;
}

/** The own-work kinds that are a test's failure (what a failing base run can explain). */
const TEST_KINDS = /test failure|package failure|panic|assertion|jest|pytest/;

const OWN_WORK: { kind: string; re: RegExp }[] = [
  { kind: "go test failure", re: /^--- FAIL: / },
  { kind: "go package failure", re: /^FAIL\s+\S+\s+[\d.]+s\b|^FAIL\s+\S+\s+\[(?:build failed|setup failed)\]/ },
  { kind: "go panic in a test", re: /^panic: / },
  { kind: "go compile or lint error", re: /^(?:\.\/)?[\w@./-]+\.go:\d+(?::\d+)?: \S/ },
  { kind: "assertion", re: /\bAssertionError\b|^\s*Error Trace:|^E\s+assert\b/ },
  { kind: "jest failure", re: /^\s*●\s.+›\s|^\s*FAIL\s+\S+\.(?:test|spec)\.[cm]?[jt]sx?/ },
  { kind: "pytest failure", re: /^FAILED \S+::|^=+ FAILURES =+/ },
  { kind: "typescript error", re: /\berror TS\d+:/ },
  { kind: "syntax error", re: /\bSyntaxError:|^error: aborting due to|^error(?:\[E\d+\])?: (?:could not compile|cannot find|mismatched types)/ },
  { kind: "rust test failure", re: /^test \S+ \.\.\. FAILED/ },
  { kind: "lint error", re: /^\s*\d+:\d+\s+error\s+\S|✖ \d+ problems? \(\d+ errors?|^\S+:\d+:\d+: .*\((?:errcheck|govet|staticcheck|revive|gosec|unused|ineffassign)\)$/ },
  { kind: "java test failure", re: /^\[ERROR\] Tests run:.*Failures: [1-9]|^\[ERROR\] .*(?:COMPILATION ERROR|cannot find symbol)/ },
];

/** The job's own-work failures in a log, or undefined when it holds none. */
export function ownWork(lines: readonly string[]): OwnWork | undefined {
  const kinds = new Set<string>();
  const tests = new Set<string>();
  const locations = new Set<string>();
  let firstLine = "";
  for (const line of lines) {
    const hit = OWN_WORK.find((r) => r.re.test(line));
    if (hit === undefined) continue;
    kinds.add(hit.kind);
    if (firstLine === "") firstLine = line;
    let m: RegExpExecArray | null;
    if ((m = /^--- FAIL: (\S+)/.exec(line)) !== null) {
      tests.add(m[1]!);
      tests.add(m[1]!.split("/")[0]!);
    }
    if ((m = /^FAIL\s+(\S+)\s/.exec(line)) !== null && !/^\[/.test(m[1]!)) locations.add(m[1]!);
    if ((m = /^(?:\.\/)?([\w@./-]+\.go):\d+/.exec(line)) !== null) locations.add(m[1]!);
    if ((m = /^\s*FAIL\s+(\S+\.(?:test|spec)\.[cm]?[jt]sx?)/.exec(line)) !== null) locations.add(m[1]!);
    if ((m = /^\s*●\s(.+?)\s›\s(.+)$/.exec(line)) !== null) tests.add(`${m[1]} › ${m[2]}`);
    if ((m = /^FAILED (\S+?)::(\S+)/.exec(line)) !== null) {
      locations.add(m[1]!);
      tests.add(m[2]!);
    }
    if ((m = /^\s*([\w@./-]+\.[cm]?[jt]sx?)[(:]\d+[,:]\d+\)?:?\s.*error TS\d+/.exec(line)) !== null) locations.add(m[1]!);
    if ((m = /^test (\S+) \.\.\. FAILED/.exec(line)) !== null) tests.add(m[1]!);
  }
  // Go prints "Error Trace:\tpath/file_test.go:42" under a testify assertion.
  for (const line of lines) {
    const m = /Error Trace:\s+([\w@./-]+\.go):\d+/.exec(line);
    if (m !== null) locations.add(m[1]!);
  }
  return kinds.size === 0 ? undefined : { kinds: [...kinds], tests: [...tests], locations: [...locations], firstLine };
}

// ---------------------------------------------------------------------------
// Link checks

type LinkClass = "transient" | "permanent" | "unknown";
interface ReportedLink {
  url: string;
  status: string;
  cls: LinkClass;
}

const LINK_JOB = /link.?check|dead.?link|lychee|markdown-link-check|check.?links/i;
const LINK_FAIL_MARK = /^\s*(?:[*•-]\s+)?(?:[✗✖]|\[(?:✖|✗|ERR|ERROR|TIMEOUT|FAILED?|[45]\d\d)\])|Status:\s*\d+/i;
const LINK_OK_MARK = /^\s*(?:✓|✔|\[200\]|\[OK\]|\[✓\])/;
const TRANSIENT_WORDS = /timeout|timed out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|\bdns\b|name resolution|network error: (?:error sending|connection|operation timed)|error sending request|connection (?:reset|refused|closed|error)|socket hang up|too many requests|rate.?limit|service unavailable|bad gateway|gateway time-?out|Status:\s*0\b/i;
const PERMANENT_WORDS = /not found|\bgone\b|\b40[01346789]\b|\b41\d\b|\b4[2-9]\d\b(?<!429)|invalid url|relative url|no such file/i;

function linkClass(line: string): { status: string; cls: LinkClass } {
  const code = /\[(\d{3})\]|Status:\s*(\d+)|\b(?:HTTP|status)[ :]+(\d{3})\b/i.exec(line);
  const n = code === null ? undefined : Number(code[1] ?? code[2] ?? code[3]);
  if (n === 404 || n === 410) return { status: String(n), cls: "permanent" };
  if (n === 408 || n === 429 || n === 0 || (n !== undefined && n >= 500 && n <= 599)) return { status: String(n), cls: "transient" };
  if (n !== undefined && n >= 400 && n <= 499) return { status: String(n), cls: "permanent" };
  if (/\[TIMEOUT\]/.test(line) || TRANSIENT_WORDS.test(line)) return { status: "timeout or connection error", cls: "transient" };
  if (PERMANENT_WORDS.test(line)) return { status: "permanent error", cls: "permanent" };
  return { status: n !== undefined ? String(n) : "unknown", cls: "unknown" };
}

/** The broken links a link checker's log reports (lychee and markdown-link-check shapes), one per URL. */
export function reportedLinks(lines: readonly string[]): ReportedLink[] {
  const seen = new Map<string, ReportedLink>();
  for (const line of lines) {
    if (LINK_OK_MARK.test(line) || !LINK_FAIL_MARK.test(line)) continue;
    const urls = line.match(URL_RE);
    if (urls === null) continue;
    const { status, cls } = linkClass(line);
    for (const raw of urls) {
      const url = cleanUrl(raw);
      // The same URL twice (a summary repeats it): permanent wins, then unknown.
      const prior = seen.get(url);
      const rank = { transient: 0, unknown: 1, permanent: 2 } as const;
      if (prior === undefined || rank[cls] > rank[prior.cls]) seen.set(url, { url, status, cls });
    }
  }
  return [...seen.values()];
}

const cleanUrl = (u: string): string => u.replace(/[.,;:!?'"`)\]]+$/, "").replace(/#.*$/, "");

/** The lines the pull request adds, over its files' patches; undefined when any patch is unavailable. */
export function addedText(pull: PullFiles | undefined): string | undefined {
  if (pull === undefined || !pull.complete) return undefined;
  const lines: string[] = [];
  for (const f of pull.files) {
    if (f.patchOmitted) return undefined;
    if (f.patch === null) continue;
    for (const l of f.patch.split("\n")) if (l.startsWith("+") && !l.startsWith("+++")) lines.push(l.slice(1));
  }
  return lines.join("\n");
}

const urlAdded = (added: string, url: string): boolean => {
  const bare = url.replace(/\/+$/, "");
  return added.includes(url) || added.includes(bare);
};

// ---------------------------------------------------------------------------
// Environment signatures

const SETUP_STEP = /install|set ?up|download|dependenc|restore|cache|prepare|bootstrap|npm (?:ci|i)\b|\byarn\b|\bpnpm\b|\bpip\b|\bapt\b|go mod|brew|checkout|initiali[sz]e|pull|login/i;

const DEPENDENCY_DOWNLOAD: RegExp[] = [
  /npm (?:ERR!|error) (?:network|code (?:ETIMEDOUT|ECONNRESET|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|ESOCKETTIMEDOUT|EPIPE)|errno (?:ETIMEDOUT|ECONNRESET|EAI_AGAIN|ENOTFOUND))/i,
  /npm (?:ERR!|error) .*(?:ETIMEDOUT|ECONNRESET|EAI_AGAIN|ENOTFOUND|socket hang up)/i,
  /\b(?:yarn|pnpm)\b.*(?:ETIMEDOUT|ECONNRESET|EAI_AGAIN|ENOTFOUND|Client network socket disconnected|network connectivity)/i,
  /error An unexpected error occurred: .*(?:ETIMEDOUT|ECONNRESET|EAI_AGAIN|getaddrinfo)/i,
  /\bfetch failed\b/i,
  /request to https?:\/\/(?:registry\.|[\w.-]*npmjs|[\w.-]*yarnpkg)[^\s]* failed/i,
  /Could not fetch [^\n]*(?:package|tarball|from)/i,
  /\bgo: .*(?:dial tcp|i\/o timeout|TLS handshake timeout|connection reset|unexpected EOF|proxy\.golang\.org.*(?:timeout|50\d))/i,
  /proxy\.golang\.org[^\n]*(?:timeout|timed out|connection reset|50[0-4])/i,
  /dial tcp [^\n]*(?:i\/o timeout|connection (?:reset|refused)|no such host)/i,
  /(?:ReadTimeoutError|Read timed out|ConnectionResetError|Connection broken|Max retries exceeded|Could not fetch URL|Temporary failure in name resolution)/,
  /\bE: (?:Failed to fetch|Unable to fetch some archives)|Temporary failure resolving|Could not resolve '[\w.-]+'|Connection timed out \[IP/,
  /curl: \((?:6|7|28|35|52|56)\)/,
  /fatal: unable to access [^\n]*(?:Could not resolve host|timed out|Failed to connect|Connection (?:reset|timed out))/i,
  /RPC failed; curl \d+|early EOF|The requested URL returned error: 5\d\d/,
  /Failed to download (?:archive|action)|Download action repository [^\n]* (?:failed|error)/i,
];

const DOCKER_CONTEXT = /docker pull|Pulling from|Pulling fs layer|Pull complete|buildx|failed to solve|error pulling image|registry-1\.docker\.io|auth\.docker\.io|ghcr\.io|gcr\.io|quay\.io|docker\.io|Unable to find image|Head "https?:\/\/[^"]*\/v2\//i;
const DOCKER_FAILURE: RegExp[] = [
  /toomanyrequests/i,
  /You have reached your (?:unauthenticated )?pull rate limit/i,
  /TLS handshake timeout/i,
  /net\/http: request canceled(?: while waiting for connection)?/i,
  /(?:dial tcp|read tcp|Get "https?:\/\/[^"]+"): [^\n]*(?:i\/o timeout|connection reset)/i,
  /i\/o timeout/i,
  /connection reset by peer/i,
  /unexpected EOF/i,
  // The registry closed the connection on a request of its API (docker compose: `Get "https://ghcr.io/v2/...": EOF`).
  /"https?:\/\/[^"\s/]+\/v2\/[^"\s]*": EOF\b/,
  /received unexpected HTTP status: 50\d|status code 50\d|50[0-4] (?:Service Unavailable|Bad Gateway|Gateway Time-?out|Internal Server Error)/i,
  /failed to fetch anonymous token/i,
];

const RUNNER_LOST: RegExp[] = [
  /The runner has received a shutdown signal/i,
  /lost communication with the server/i,
  /The hosted runner encountered an error/i,
  /The self-hosted runner: .* lost/i,
  /runner .* (?:is no longer available|was terminated)/i,
];

// ---------------------------------------------------------------------------
// The signature table: every row, in the order it is tried. A row either decides or passes.

interface Context {
  job: FailedJob;
  lines: string[];
  text: string;
  failedStep: JobStep | undefined;
  own: OwnWork | undefined;
  pull: PullFiles | undefined;
  base: BaseFailure | "unavailable" | undefined;
  links: ReportedLink[];
}

type Decision = { row: RowId; verdict: Verdict; reason: string } | { needsBase: true } | undefined;

interface Signature {
  row: RowId;
  /** Which log it reads: the job's `own` work, a `link` checker's report, or the `environment` around it. */
  scope: "link" | "own" | "environment";
  decide(c: Context): Decision;
}

const firstMatch = (res: readonly RegExp[], lines: readonly string[]): string | undefined => {
  for (const line of lines) for (const re of res) if (re.test(line)) return line.trim().slice(0, 200);
  return undefined;
};

/** A failing location is touched when a changed file is it, or sits in its directory (a Go package's import path ends in the directory). */
export function touched(files: readonly ChangedFile[], location: string): ChangedFile | undefined {
  const dirOf = (p: string): string => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
  const isFile = /\.[A-Za-z0-9]{1,5}$/.test(location.split("/").at(-1) ?? "");
  const where = isFile ? dirOf(location) : location;
  return files.find((f) => {
    if (f.path === location || location.endsWith(`/${f.path}`)) return true;
    const dir = dirOf(f.path);
    if (dir === "") return isFile && where === "";
    return where === dir || where.endsWith(`/${dir}`);
  });
}

/** Files whose change can break any package: a dependency manifest, build or CI configuration. */
const SHARED_CONFIG = /(?:^|\/)(?:go\.(?:mod|sum)|package(?:-lock)?\.json|yarn\.lock|pnpm-lock\.yaml|requirements[\w.-]*\.txt|pyproject\.toml|Cargo\.(?:toml|lock)|pom\.xml|build\.gradle[\w.]*|Makefile|[\w.-]+\.mk|Dockerfile[\w.-]*|docker-compose[\w.-]*\.ya?ml|\.github\/[\w./-]+|scripts\/[\w./-]+)$/;

/** A documentation file at the root changes no package. */
const DOC_FILE = /\.(?:md|markdown|txt|rst|adoc)$|^(?:LICENSE|NOTICE|CODEOWNERS|OWNERS)$/i;

export const SIGNATURES: readonly Signature[] = [
  {
    // A 404/410, any permanent error, or any reported URL the pull request adds or changes: the author's link. A pull request
    // whose patch cannot be read cannot be shown not to have added it.
    row: "link-real",
    scope: "link",
    decide(c) {
      const links = c.links;
      if (links.length === 0) return undefined;
      const permanent = links.filter((l) => l.cls !== "transient");
      if (permanent.length > 0) return { row: "link-real", verdict: "related", reason: `a link check reports ${permanent[0]!.url} as ${permanent[0]!.status}, a permanent failure` };
      const added = addedText(c.pull);
      if (added === undefined) return { row: "link-real", verdict: "related", reason: "a link check failed, and the pull request's added lines could not be read, so it is not shown that it adds none of the broken links" };
      const mine = links.find((l) => urlAdded(added, l.url));
      if (mine !== undefined) return { row: "link-real", verdict: "related", reason: `a link check reports ${mine.url}, a URL the pull request adds, as ${mine.status}` };
      return undefined;
    },
  },
  {
    // Every reported broken link is a timeout, a connection or DNS error, a 429 or a 5xx, and none is a URL the pull request adds.
    row: "link-transient",
    scope: "link",
    decide(c) {
      const links = c.links;
      // A transient link failure never excuses a failure in the job's own work beside it (a compile error, an assertion).
      if (c.own !== undefined || links.length === 0 || links.some((l) => l.cls !== "transient") || addedText(c.pull) === undefined) return undefined;
      return { row: "link-transient", verdict: "unrelated", reason: `every broken link is transient (${links.slice(0, 3).map((l) => `${l.url}: ${l.status}`).join("; ")}) and none is added by the pull request` };
    },
  },
  {
    // The same failing test failed in the base branch's recent run of the same workflow: the pull request did not cause it.
    row: "base-failure",
    scope: "own",
    decide(c) {
      if (c.own === undefined || c.own.tests.length === 0) return undefined;
      // The base's failing test explains test failures only: a compile or lint error beside it is the change's own.
      if (c.own.kinds.some((k) => !TEST_KINDS.test(k))) return undefined;
      if (c.base === undefined) return { needsBase: true };
      if (c.base === "unavailable") return undefined;
      const failed = new Set(c.base.failedTests);
      const top = c.own.tests.filter((t) => !t.includes("/"));
      const mine = top.length > 0 ? top : c.own.tests;
      return mine.every((t) => failed.has(t)) ? { row: "base-failure", verdict: "unrelated", reason: `${mine.slice(0, 3).join(", ")} also failed on the base branch's recent run of ${c.job.workflow}: a flaky or broken base, not this change` } : undefined;
    },
  },
  {
    // The failing file, package or test is one the pull request touches (or names in a changed line).
    row: "touched-failure",
    scope: "own",
    decide(c) {
      if (c.own === undefined || c.pull === undefined) return undefined;
      for (const loc of c.own.locations) {
        const f = touched(c.pull.files, loc);
        if (f !== undefined) return { row: "touched-failure", verdict: "related", reason: `${c.own.kinds[0]} in ${loc}, which the pull request touches (${f.path})` };
      }
      const changed = c.pull.files.flatMap((f) => (f.patch ?? "").split("\n").filter((l) => /^[+-]/.test(l))).join("\n");
      const named = c.own.tests.find((t) => !t.includes(" ") && t.length >= 6 && changed.includes(t));
      return named !== undefined ? { row: "touched-failure", verdict: "related", reason: `${c.own.kinds[0]} in ${named}, which a changed line of the pull request names` } : undefined;
    },
  },
  {
    // A named failing location with nothing the pull request changes in it, and no changed file that can break every package.
    row: "untouched-package",
    scope: "own",
    decide(c) {
      if (c.own === undefined || c.pull === undefined || !c.pull.complete || c.own.locations.length === 0) return undefined;
      if (c.own.kinds.some((k) => /compile|lint|typescript|syntax/.test(k))) return undefined;
      // A changed file at the repository root can be the failing package itself (a Go import path does not say where it sits), or anything's build.
      const shared = c.pull.files.find((f) => SHARED_CONFIG.test(f.path) || (!f.path.includes("/") && !DOC_FILE.test(f.path)));
      if (shared !== undefined) return undefined;
      return { row: "untouched-package", verdict: "unrelated", reason: `${c.own.kinds[0]} in ${c.own.locations.slice(0, 2).join(", ")}, where the pull request changes nothing (${c.pull.files.length} file(s) changed elsewhere, none a dependency or build file)` };
    },
  },
  {
    // A registry or pull failure while pulling an image.
    row: "registry-pull",
    scope: "environment",
    decide(c) {
      if (!DOCKER_CONTEXT.test(c.text)) return undefined;
      const hit = firstMatch(DOCKER_FAILURE, c.lines);
      return hit === undefined ? undefined : { row: "registry-pull", verdict: "unrelated", reason: `an image pull failed at the registry: ${hit}` };
    },
  },
  {
    // A network failure while a setup or install step fetched a dependency or a tool.
    row: "dependency-download",
    scope: "environment",
    decide(c) {
      const hit = firstMatch(DEPENDENCY_DOWNLOAD, c.lines);
      if (hit === undefined) return undefined;
      const step = c.failedStep?.name;
      const inSetup = step !== undefined ? SETUP_STEP.test(step) : /^Run (?:npm (?:ci|install)|yarn|pnpm|pip|go mod|apt)/m.test(c.text) || /##\[group\]Run (?:npm (?:ci|install)|yarn|pnpm|pip|go mod|sudo apt|apt)/.test(c.text);
      if (!inSetup) return undefined;
      return { row: "dependency-download", verdict: "unrelated", reason: `a dependency or tool download failed in ${step !== undefined ? `step "${step}"` : "a setup step"}: ${hit}` };
    },
  },
  {
    row: "runner-lost",
    scope: "environment",
    decide(c) {
      const hit = firstMatch(RUNNER_LOST, c.lines);
      return hit === undefined ? undefined : { row: "runner-lost", verdict: "unrelated", reason: `the runner was lost: ${hit}` };
    },
  },
  {
    // A timeout of the job while a setup or install step ran.
    row: "setup-timeout",
    scope: "environment",
    decide(c) {
      if (c.job.conclusion !== "timed_out") return undefined;
      const step = c.job.steps.find((s) => s.conclusion === "failure" || s.conclusion === "timed_out" || s.conclusion === "cancelled");
      return step !== undefined && SETUP_STEP.test(step.name) ? { row: "setup-timeout", verdict: "unrelated", reason: `the job timed out in its setup step "${step.name}"` } : undefined;
    },
  },
  {
    // No step ran: the job never started its work (a lost or unavailable runner).
    row: "never-started",
    scope: "environment",
    decide(c) {
      const started = c.job.steps.some((s) => s.conclusion !== null && s.conclusion !== "skipped");
      return !started && c.job.conclusion === "failure" ? { row: "never-started", verdict: "unrelated", reason: "no step of the job started: it never ran its work" } : undefined;
    },
  },
];

/** Normalise a line for the fingerprint: timestamps, hashes, numbers and paths removed. */
export function normaliseLine(line: string): string {
  return line
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z?/g, "")
    .replace(/https?:\/\/\S+/g, "<url>")
    .replace(/(?:[\w.@~-]*\/)+[\w.@~-]*/g, "<path>")
    .replace(/\b[0-9a-f]{7,64}\b/g, "<hash>")
    .replace(/\d+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function fingerprintOf(job: FailedJob, own: OwnWork | undefined, lines: readonly string[], failedStep: JobStep | undefined): string {
  const first =
    own?.firstLine ??
    firstMatch([...DEPENDENCY_DOWNLOAD, ...DOCKER_FAILURE, ...RUNNER_LOST], lines) ??
    lines.find((l) => /\b(?:error|fail(?:ed|ure)?|timeout|timed out)\b/i.test(l)) ??
    "";
  const parts = [job.workflow, job.job, failedStep?.name ?? "", own?.tests[0] ?? "", normaliseLine(first)];
  return createHash("sha1").update(parts.join("\u0000")).digest("hex").slice(0, 12);
}

/** The classification of one failed job (§18.1). */
export function classifyJob(job: FailedJob, pull: PullFiles | undefined, base?: BaseFailure | "unavailable"): JobVerdict {
  const lines = job.log === undefined ? [] : logLines(job.log);
  const text = lines.join("\n");
  const failedStep = job.steps.find((s) => s.conclusion === "failure" || s.conclusion === "timed_out" || s.conclusion === "cancelled");
  const own = ownWork(lines);
  const looksLikeLinks = LINK_JOB.test(`${job.workflow} ${job.job} ${job.workflowPath ?? ""}`) || LINK_JOB.test(text);
  const links = looksLikeLinks ? reportedLinks(lines) : [];
  const fingerprint = fingerprintOf(job, own, lines, failedStep);
  const ctx: Context = { job, lines, text, failedStep, own, pull, base, links };
  for (const sig of SIGNATURES) {
    // An environment signature never overrides a failure in the job's own work.
    if (sig.scope === "environment" && own !== undefined) continue;
    // A log with an own-work failure is not a link report; a log without one is not judged by the own-work rows.
    if (sig.scope === "own" && own === undefined) continue;
    const d = sig.decide(ctx);
    if (d === undefined) continue;
    if ("needsBase" in d) return { verdict: "related", row: "ambiguous", reason: "the base branch's failures are needed", fingerprint, needsBase: true };
    return { verdict: d.verdict, row: d.row, reason: d.reason, fingerprint };
  }
  const why = job.log === undefined ? "the job's log could not be read" : own !== undefined ? `${own.kinds[0]} that no row shows to be unrelated` : "no signature matched the log";
  return { verdict: "related", row: "ambiguous", reason: `${why}: it is the author's to see`, fingerprint };
}

/** The failed tests of a base branch's job log, for the flaky-on-base row. */
export function failedTestsOf(log: string | undefined): string[] {
  if (log === undefined) return [];
  return ownWork(logLines(log))?.tests.filter((t) => !t.includes("/")) ?? [];
}

export interface Classification {
  verdict: Verdict;
  /** 12 hex over every failed job's fingerprint. */
  fingerprint: string;
  jobs: (JobVerdict & { workflow: string; job: string })[];
  reason: string;
}

/** The pull request's verdict: unrelated only when every failed job is; the fingerprint is over all of them. */
export function classify(jobs: readonly FailedJob[], pull: PullFiles | undefined, base?: (job: FailedJob) => BaseFailure | "unavailable" | undefined): Classification {
  if (jobs.length === 0) return { verdict: "related", fingerprint: createHash("sha1").update("none").digest("hex").slice(0, 12), jobs: [], reason: "no failed job could be read: the author sees it" };
  const verdicts = jobs.map((j) => ({ ...classifyJob(j, pull, base?.(j)), workflow: j.workflow, job: j.job }));
  const fingerprint = createHash("sha1").update(verdicts.map((v) => v.fingerprint).sort().join(",")).digest("hex").slice(0, 12);
  const related = verdicts.find((v) => v.verdict === "related");
  const reason = related !== undefined ? `${related.workflow} / ${related.job}: ${related.reason}` : verdicts.map((v) => `${v.workflow} / ${v.job}: ${v.reason}`).join("; ");
  return { verdict: related !== undefined ? "related" : "unrelated", fingerprint, jobs: verdicts, reason };
}
