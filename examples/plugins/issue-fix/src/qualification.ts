// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { readFileSync } from "node:fs";
import { checkoutWriteDigest, type EvidenceRecord, type ValidationStatus, type Validator } from "@graphloom/sdk";
import { exampleBenchReport } from "./bench.js";
import { ARBITRATE_STAGE, CODING_AGENT, COMMAND, DESIGN_RULING_APPROVAL, FIX_STAGE, GET_ISSUE, LIST_ISSUE_CLOSING_PULLS, LIST_ISSUE_COMMENTS, LIST_ISSUE_TIMELINE, LIST_PULLS, REVIEW_STAGE, TRIAGE_STAGE } from "./constants.js";
import type { DecisionRecord } from "./decision-record.js";
import { definitionFor } from "./graph.js";
import { parseProfile } from "./profile.js";
import { designPointCommand, proofTestRef, type ArbiterResult, type ProofTest } from "./rulings.js";
import { goTestRunner } from "./runners/go-test.js";
import { vitestRunner } from "./runners/vitest.js";

/** A profile shipped in the bundle's `profiles/` directory, as JSON: the cases judge against these exact files. */
export function shippedProfile(name: "banyandb" | "banyandb-ql" | "graphloom" | "canopy"): unknown {
  return JSON.parse(readFileSync(new URL(`../profiles/${name}.json`, import.meta.url), "utf8")) as unknown;
}

const BANYANDB = shippedProfile("banyandb");
const GRAPHLOOM = shippedProfile("graphloom");
const CHANGES_PATH = "CHANGES.md";
/** The banyandb profile for a repository that keeps a changelog, which the shipped one does not name since 0.44.0. */
const WITH_CHANGELOG: unknown = { ...(BANYANDB as object), changelog: { path: CHANGES_PATH, rule: "first-release-section-entry" } };
/** The banyandb profile's own command ids. */
const BYDB = { testCi: "test-ci", build: "build", lint: "lint", check: "check" } as const;

/** One expected outcome, derived from a requirement statement rather than from any validator's code. */
export interface QualificationCase {
  validatorId: string;
  name: string;
  /** The profile the case judges against, as the task's config carries it. */
  config: unknown;
  evidence: EvidenceRecord[];
  /** Earlier generations' evidence, as the controller passes it. */
  history?: EvidenceRecord[];
  /** The task's request, for a validator that reads the issue it names. */
  request?: string;
  expected: ValidationStatus;
}

export interface QualificationReport {
  ok: boolean;
  summary: string;
  candidateMismatches: string[];
  baselineMismatches: string[];
}

type ValidatorLookup = (validatorId: string) => Validator | undefined;

/** The live change every case is judged against. */
const DIGEST = "qualify-digest";
const OTHER = "qualify-stale-digest";
const TEST = "TestSchedulerReportsLongActions";

let seq = 0;
const ref = () => `qualify-${++seq}`;

const READY: DecisionRecord = {
  status: "ready",
  summary: "Warn while a scheduled action is still running instead of reporting a timeout.",
  test: { package: "./pkg/timestamp", name: TEST, expectedValueSource: "the issue's expected behaviour section" },
  productionCaller: "pkg/timestamp.Scheduler.trigger",
  decisions: [
    { point: "What happens at the timeout", tier: "behaviour", options: ["cancel", "warn and wait"], chosen: "warn and wait", basis: "the issue: it should not be reported as an error" },
    { point: "Keep counting TotalTasksTimeout", tier: "product", options: ["keep", "stop"], basis: "changes what the metric means" },
  ],
  openQuestions: ["Should TotalTasksTimeout keep counting actions that are still running?"],
};

/** A revert patch as `diff -u` writes it: `---`/`+++` headers and no `diff --git` line, which git apply also takes. */
const BARE_REVERT_PATCH = "--- a/pkg/timestamp/scheduler.go\n+++ b/pkg/timestamp/scheduler.go\n@@ -1,2 +1,3 @@\n func (s *Scheduler) trigger() {\n+\ts.warn()\n }\n";

const implementer = (record: unknown): EvidenceRecord => ({
  ref: ref(),
  kind: "other",
  candidateDigest: DIGEST,
  payload: {
    codingAgent: { harness: "claude-code", status: "completed", output: record },
    producer: { operationId: "op-implement", stageId: FIX_STAGE, purpose: "work", readOnly: false, kind: "agent", executorId: CODING_AGENT.id },
  },
});

interface RunOptions {
  from?: "base" | "candidate";
  paths?: string[];
  mutations?: string[];
  prepared?: boolean;
  op?: string;
  report?: string;
  stdout?: string;
  digest?: string;
  stageId?: string;
  purpose?: string;
  timedOut?: boolean;
  reverted?: boolean;
  revertedPaths?: string[];
  /** The argv the run executed; a regression run defaults to the one for the case's recorded test. */
  argv?: string[];
}

const command = (id: string, exitCode: number, o: RunOptions = {}): EvidenceRecord => ({
  ref: ref(),
  kind: "command",
  candidateDigest: o.digest ?? DIGEST,
  payload: {
    command: {
      id,
      argv: o.argv ?? [id],
      exitCode,
      signal: null,
      timedOut: o.timedOut ?? false,
      aborted: false,
      durationMs: 1,
      stdoutTail: o.stdout ?? "",
      stderrTail: "",
      ...(o.report !== undefined ? { report: { text: o.report, truncated: false } } : {}),
    },
    checkout: {
      from: o.from ?? "candidate",
      base: "base-commit",
      commit: `${o.from ?? "candidate"}-commit`,
      paths: o.paths ?? ["CHANGES.md", "pkg/timestamp/scheduler.go", "pkg/timestamp/scheduler_test.go"],
      prepared: o.prepared ?? true,
      mutations: o.mutations ?? [],
      phase: "run",
      ...(o.reverted ? { reverted: true, revertedPaths: o.revertedPaths ?? [] } : {}),
    },
    producer: { operationId: o.op ?? `op-${o.from ?? "candidate"}`, stageId: o.stageId ?? FIX_STAGE, purpose: o.purpose ?? "check", readOnly: true, kind: "command" },
  },
});

const events = (...lines: object[]) => lines.map((l) => JSON.stringify(l)).join("\n");
const failedByAssertion = events(
  { Action: "run", Test: TEST },
  { Action: "output", Test: TEST, Output: "scheduler_test.go:42: expected no timeout error\n" },
  { Action: "fail", Test: TEST },
  { Action: "fail", Package: "p" },
);
const passedReport = events({ Action: "run", Test: TEST }, { Action: "pass", Test: TEST }, { Action: "pass", Package: "p" });
const panicked = events(
  { Action: "run", Test: TEST },
  { Action: "output", Test: TEST, Output: "panic: runtime error: invalid memory address or nil pointer dereference [recovered]\n" },
  { Action: "fail", Test: TEST },
  { Action: "fail", Package: "p" },
);
const buildFailed = events({ ImportPath: "p [p.test]", Action: "build-fail" }, { Action: "fail", Package: "p", Output: "FAIL p [build failed]\n" });

const SUITE_READY: DecisionRecord = { ...READY, test: { ...READY.test!, focus: "scheduler warns while an action runs" } };
const spec = (text: string, state: string, node = "It", failureNode = state === "passed" ? "" : node) => ({ text, node, state, failureNode, message: "" });
/** A suite's go test -json report followed by the line naming the Ginkgo specs that ran. */
const suite = (report: string, specs: Array<ReturnType<typeof spec>>) => `${report}\n${JSON.stringify({ GraphLoomGinkgo: { specs } })}`;
const FOCUSED = "scheduler warns while an action runs";

const red = (report: string, exitCode = 1, o: RunOptions = {}) =>
  command(COMMAND.regression, exitCode, { from: "base", paths: ["pkg/timestamp/scheduler_test.go"], report, ...o });
/** RED retried against the candidate with the implementer's own patch undoing the behavioral fix. */
const redReverted = (report: string, exitCode = 1, o: RunOptions = {}) =>
  command(COMMAND.regression, exitCode, { from: "candidate", reverted: true, revertedPaths: ["pkg/timestamp/scheduler.go"], report, ...o });
const green = (report = passedReport, exitCode = 0, o: RunOptions = {}) => command(COMMAND.regression, exitCode, { report, ...o });
const candidate = (overrides: Partial<Record<string, number>> = {}, o: RunOptions = {}): EvidenceRecord[] => [
  green(passedReport, overrides[COMMAND.regression] ?? 0, o),
  ...[BYDB.testCi, BYDB.build, BYDB.lint, BYDB.check].map((id) => command(id, overrides[id] ?? 0, o)),
];

const CHANGES = "# Changes by Version\n\nRelease Notes.\n\n## 0.12.0\n\n### Bug Fixes\n\n- Warn instead of reporting a timeout for long scheduled actions.\n\n## 0.11.0\n\n- Older.\n";
const file = (bytes: string, digest = DIGEST): EvidenceRecord => ({ ref: ref(), kind: "file", candidateDigest: digest, payload: { path: CHANGES_PATH, bytes }, fingerprint: `fp-${seq}` });
const diff = (added: string): EvidenceRecord => command(COMMAND.changesDiff, 0, { stdout: `diff --git a/CHANGES.md b/CHANGES.md\n+++ b/CHANGES.md\n@@ -9,0 +10 @@\n+${added}\n` });

const comment = (severity: string | undefined) => ({
  path: "pkg/timestamp/scheduler.go",
  start_line: 10,
  end_line: 12,
  category: "bug",
  ...(severity !== undefined ? { severity } : {}),
  content: "Close waits for an action that ignores cancellation.",
});
/** The code reviewer's structured result. */
const reviewed = (comments: object[], summary: object = { total_files: 3, reviewed_files: 3, skipped: [] }, prior: Record<string, string> = {}) => ({
  comments,
  prior: Object.entries(prior).map(([finding, status]) => ({ finding, status, reason: status })),
  summary,
});
interface CodeReviewOptions {
  status?: string;
  readOnly?: boolean;
  digest?: string;
}
const codeReviewRun = (output: unknown, o: CodeReviewOptions = {}): EvidenceRecord => ({
  ref: ref(),
  kind: "other",
  candidateDigest: o.digest ?? DIGEST,
  payload: {
    codingAgent: { harness: "codex", status: o.status ?? "completed", output },
    producer: { operationId: "op-code-review", stageId: REVIEW_STAGE, purpose: "review", readOnly: o.readOnly ?? true, kind: "agent", executorId: CODING_AGENT.id },
  },
});
const SCHEDULER_PATH = "pkg/timestamp/scheduler.go";
const SCHEDULER = "package timestamp\n\nfunc (s *Scheduler) Close() {\n\tctx, done := context.WithTimeout(context.Background(), s.closeTimeout)\n\tdefer done()\n\ts.wait(ctx)\n}\n";
const BOUNDED = { path: SCHEDULER_PATH, line: 4, text: "ctx, done := context.WithTimeout(context.Background(), s.closeTimeout)" };
/** The verifier's verdict on F1. */
const verification = (verdict: string, quotes: object[] = [], digest = DIGEST): EvidenceRecord => ({
  ref: ref(),
  kind: "other",
  candidateDigest: digest,
  payload: {
    codingAgent: { harness: "claude-code", status: "completed", output: { verdicts: [{ finding: "F1", verdict, reason: `${verdict} by the verifier`, quotes }] } },
    producer: { operationId: "op-verify", stageId: REVIEW_STAGE, purpose: "diagnostic", readOnly: true, kind: "agent", executorId: CODING_AGENT.id },
  },
});
const confirmed = (digest = DIGEST) => verification("confirmed", [{ path: SCHEDULER_PATH, line: 6, text: "s.wait(ctx)" }], digest);
const refuted = (quotes: object[] = [BOUNDED]) => verification("refuted", quotes);
const scheduler = (bytes = SCHEDULER, digest = DIGEST): EvidenceRecord => ({ ref: ref(), kind: "file", candidateDigest: digest, payload: { path: SCHEDULER_PATH, bytes }, fingerprint: `fp-${seq}` });
/** F1, raised and confirmed on an earlier change in an earlier generation. */
const confirmedEarlier = () => [codeReviewRun(reviewed([comment("high")]), { digest: OTHER }), confirmed(OTHER)];
/** Clean review rounds on `n` earlier changes. */
const earlierRounds = (n: number) => Array.from({ length: n }, (_, i) => codeReviewRun(reviewed([]), { digest: `${OTHER}-${i + 1}` }));

const c = (validatorId: string, name: string, evidence: EvidenceRecord[], expected: ValidationStatus, history?: EvidenceRecord[], config: unknown = BANYANDB): QualificationCase => ({
  validatorId,
  name,
  config,
  evidence: withRegressionArgv(validatorId === "open-code-review" ? withOtherAspects(evidence) : evidence, config),
  expected,
  ...(history !== undefined ? { history } : {}),
});

/**
 * A code review case's evidence with the rest of its round (issue-fix 0.24.0): a discovery round reviews the correctness,
 * maintainability and security aspects in turn, so after the case's own passes (the graph's order reads the first as
 * correctness) come a clean maintainability pass and a clean security pass. A verify-only round's passes are read as passes of
 * every aspect, and a case with no pass on the change stays without one.
 */
function withOtherAspects(evidence: EvidenceRecord[]): EvidenceRecord[] {
  const last = evidence.filter((e) => (e.payload as { producer?: { purpose?: string } } | undefined)?.producer?.purpose === "review").at(-1);
  if (last === undefined) return evidence;
  const digest = last.candidateDigest ?? DIGEST;
  return [...evidence, codeReviewRun(reviewed([]), { digest }), codeReviewRun(reviewed([]), { digest })];
}

/**
 * A regression run names its test only in its argv: give each regression run
 * without an explicit argv the one the profile's runner builds for the
 * case's recorded test, as a real check job would have run.
 */
function withRegressionArgv(evidence: EvidenceRecord[], config: unknown): EvidenceRecord[] {
  const record = [...evidence].reverse().find((e) => (e.payload as { producer?: { purpose?: string } } | undefined)?.producer?.purpose === "work");
  const test = (record?.payload as { codingAgent?: { output?: DecisionRecord } } | undefined)?.codingAgent?.output?.test;
  if (test === undefined) return evidence;
  const argv = parseProfile(config).runner.argv(test);
  return evidence.map((e) => {
    const command = (e.payload as { command?: { id?: string; argv?: string[] } } | undefined)?.command;
    if (command?.id !== COMMAND.regression || command.argv?.length !== 1 || command.argv[0] !== COMMAND.regression) return e;
    return { ...e, payload: { ...(e.payload as object), command: { ...command, argv } } };
  });
}

// The graphloom profile: the vitest runner, npm build checks, no changelog.
const TS_TEST = "packages/sdk/src/scope.test.ts";
const TS_SOURCE = "packages/sdk/src/scope.ts";
const TS_NAME = "writeScopeAllows forbids a path below an excluded directory";
const TS_READY: DecisionRecord = {
  ...READY,
  test: { package: TS_TEST, name: TS_NAME, expectedValueSource: "the issue: an excluded directory covers everything below it" },
  productionCaller: "packages/sdk/src/scope.ts writeScopeAllows",
};
/** vitest's report as the runner reduces it: the named test's results and each file's own error. */
const vitest = (tests: Array<{ status: string; failure?: string; hook?: boolean; scope?: string[] }>, fileMessage = "") =>
  JSON.stringify({
    GraphLoomVitest: {
      target: { file: TS_TEST, name: TS_NAME },
      files: [{ name: `/w/${TS_TEST}`, status: tests.some((t) => t.status === "failed") || fileMessage !== "" ? "failed" : "passed", message: fileMessage }],
      tests: tests.map((t) => ({ fullName: TS_NAME, status: t.status, failure: t.failure ?? "", hook: t.hook ?? false, scope: t.scope ?? [] })),
    },
  });
const tsAssertion = vitest([{ status: "failed", failure: "AssertionError: expected true to be false // Object.is equality\n    at scope.test.ts:12:5" }]);
const tsPassed = vitest([{ status: "passed" }]);
const TS_PATHS = [TS_SOURCE, TS_TEST];
const g = (validatorId: string, name: string, evidence: EvidenceRecord[], expected: ValidationStatus): QualificationCase => c(validatorId, name, evidence, expected, undefined, GRAPHLOOM);
const tsRed = (report: string, exitCode = 1, o: RunOptions = {}) => command(COMMAND.regression, exitCode, { from: "base", paths: [TS_TEST], report, ...o });
const tsGreen = (report = tsPassed, exitCode = 0, o: RunOptions = {}) => command(COMMAND.regression, exitCode, { paths: TS_PATHS, report, ...o });
const tsBuilds = (overrides: Partial<Record<string, number>> = {}, skip: string[] = []) =>
  ["typecheck", "build", "test"].filter((id) => !skip.includes(id)).map((id) => command(id, overrides[id] ?? 0, { paths: TS_PATHS }));

/** The graphloom profile with one `final` tier command, for the final-checks cases. */
const FINAL_PROFILE: unknown = {
  ...(GRAPHLOOM as object),
  commands: [...(GRAPHLOOM as { commands: object[] }).commands, { id: "smoke", argv: ["npm", "run", "smoke"], requirement: "final-checks", tier: "final" }],
};
const f = (name: string, evidence: EvidenceRecord[], expected: ValidationStatus): QualificationCase => c("final-checks", name, evidence, expected, undefined, FINAL_PROFILE);
const finalCommand = (exitCode: number, o: RunOptions = {}): EvidenceRecord => command("smoke", exitCode, { stageId: REVIEW_STAGE, ...o });

/** The banyandb-ql profile, whose `bench-gates` command the benchmark cases judge. */
const BANYANDB_QL = shippedProfile("banyandb-ql");
const bg = (name: string, evidence: EvidenceRecord[], expected: ValidationStatus): QualificationCase => c("bench-gates", name, evidence, expected, undefined, BANYANDB_QL);
const benchEnvelope = (patch?: (report: Record<string, unknown>) => void): string =>
  JSON.stringify({ harness: { image: "golang:1.26.10", imageGo: "go version go1.26.10 linux/amd64", cpus: 4, memory: "8g", memorySwap: "8g" }, report: exampleBenchReport(patch) });
const benchRun = (report: string, o: RunOptions & { exitCode?: number } = {}): EvidenceRecord => command("bench-gates", o.exitCode ?? 0, { stageId: REVIEW_STAGE, report, ...o });
const gate = (report: Record<string, unknown>, name: string): Record<string, number> => (report.gates as Record<string, Record<string, number>>)[name]!;

// ---- design-ruling (docs/design-issue-fix-graph.md, "Rehearsal and qualification") -----------

const ISSUE_BODY = "Backups longer than five minutes are reported as action timed out. A running backup is not an error; report it as running.";
const issueRead = (): EvidenceRecord => ({
  ref: ref(),
  kind: "other",
  candidateDigest: DIGEST,
  payload: {
    github: { item: { number: 14111, title: "Scheduler reports long actions as timed out", state: "open", url: "u", labels: [], body: ISSUE_BODY } },
    producer: { operationId: "op-issue", stageId: FIX_STAGE, purpose: "diagnostic", readOnly: true, kind: "command", executorId: GET_ISSUE.id },
  },
});
const commentsRead = (): EvidenceRecord => ({
  ref: ref(),
  kind: "other",
  candidateDigest: DIGEST,
  payload: {
    github: { items: [{ author: "maintainer", createdAt: "2026-09-01", body: "Close must stay bounded: never wait on an action without a deadline." }], page: { complete: true } },
    producer: { operationId: "op-comments", stageId: FIX_STAGE, purpose: "diagnostic", readOnly: true, kind: "command", executorId: LIST_ISSUE_COMMENTS.id },
  },
});
/** The visit's pinned design point: F1, raised and disputed at the design level. */
const pinnedPoint = (finding = "F1"): EvidenceRecord => ({
  ref: ref(),
  kind: "command",
  candidateDigest: DIGEST,
  payload: {
    command: { ...designPointCommand(finding), exitCode: 0, signal: null, timedOut: false, aborted: false, durationMs: 1, stdoutTail: `${finding}\n`, stderrTail: "" },
    producer: { operationId: "op-point", stageId: ARBITRATE_STAGE, attempt: 1, purpose: "diagnostic", readOnly: true, kind: "command" },
  },
});
const PROOF: ProofTest = {
  path: "pkg/timestamp/arbiter_proof_test.go",
  name: "TestCloseIsBounded",
  content: "package timestamp\n\nimport \"testing\"\n\nfunc TestCloseIsBounded(t *testing.T) {}\n",
  expect: "pass",
  shows: "Close returns once its timeout passes.",
};
const RULING: ArbiterResult = {
  finding: "F1",
  ruling: "implementation-stands",
  summary: "The maintainer asks for a bounded Close, and Close waits under a timeout.",
  design: [{ source: "comment:1", quote: "Close must stay bounded", says: "Close may not wait without a deadline." }],
  code: [{ path: SCHEDULER_PATH, line: 4, quote: BOUNDED.text }],
  proofTests: [],
  undecidable: { question: "", implementation: "", review: "" },
};
const arbiterRun = (output: unknown, o: { continued?: boolean; sessionRef?: string } = {}): EvidenceRecord => ({
  ref: ref(),
  kind: "other",
  candidateDigest: DIGEST,
  resultSchema: "design-ruling-v1",
  payload: {
    codingAgent: { harness: "codex", status: "completed", output, continued: o.continued ?? false, sessionRef: o.sessionRef ?? "codex-arbiter" },
    producer: { operationId: "op-arbiter", stageId: ARBITRATE_STAGE, attempt: 1, purpose: "review", readOnly: true, kind: "agent", executorId: CODING_AGENT.id },
  },
});
const proofRunRecord = (t: ProofTest, report: string, exitCode: number): EvidenceRecord => {
  const record = command(COMMAND.proof, exitCode, { stageId: ARBITRATE_STAGE, report, argv: goTestRunner.argv(proofTestRef(parseProfile(BANYANDB), t)) });
  const payload = record.payload as { checkout: Record<string, unknown> };
  payload.checkout.written = [{ path: t.path, digest: checkoutWriteDigest(t.content), bytes: Buffer.byteLength(t.content) }];
  return record;
};
const proofEvents = (status: "pass" | "fail") => events({ Action: "run", Test: PROOF.name }, ...(status === "fail" ? [{ Action: "output", Test: PROOF.name, Output: "proof_test.go:5: got unbounded\n" }] : []), { Action: status, Test: PROOF.name }, { Action: status, Package: "p" });
/** The verifier's design-level verdict on F1, the review pass that raised it, the issue and its thread: the design point a visit takes up. */
const disputedPoint = (): EvidenceRecord[] => [
  issueRead(),
  commentsRead(),
  codeReviewRun(reviewed([comment("high")])),
  {
    ...verification("confirmed", [{ path: SCHEDULER_PATH, line: 6, text: "s.wait(ctx)" }]),
    payload: {
      codingAgent: { harness: "claude-code", status: "completed", output: { verdicts: [{ finding: "F1", verdict: "confirmed", reason: "Close waits", quotes: [], designLevel: true, designBasis: "Whether Close must be bounded is the design's call.", ruling: "" }] } },
      producer: { operationId: "op-verify", stageId: REVIEW_STAGE, purpose: "diagnostic", readOnly: true, kind: "agent", executorId: CODING_AGENT.id },
    },
  },
  pinnedPoint(),
];
const approvalRecord = (decision: "approve" | "decline", inputs?: Record<string, string>): EvidenceRecord => ({
  ref: ref(),
  kind: "other",
  payload: { type: "operator-approval", approvalId: DESIGN_RULING_APPROVAL, decision, files: [], ...(inputs !== undefined ? { inputs } : {}), operator: "maintainer", at: "2026-11-19T00:00:00.000Z", generation: 2 },
});
const dr = (name: string, evidence: EvidenceRecord[], expected: ValidationStatus): QualificationCase => c("design-ruling", name, evidence, expected);

/** The issue the triage cases judge: the banyandb profile's repository, issue 14111. */
const TRIAGE_REQUEST = "Fix apache/skywalking#14111.";
const TRIAGE_REPO = { owner: "apache", repo: "skywalking" };
/** The repository the pull request is opened against: the profile's `project`. */
const TRIAGE_PULLS_REPO = { owner: "apache", repo: "skywalking-banyandb" };
const githubRead = (id: string, executorId: string, github: Record<string, unknown>): EvidenceRecord => ({
  ref: `${id}-${ref()}`,
  kind: "other",
  payload: { github, producer: { operationId: `op-${id}`, stageId: TRIAGE_STAGE, purpose: "diagnostic", readOnly: true, kind: "command", executorId } },
});
/** Triage's four reads: the issue (`state`), its timeline events, GitHub's closing references and the repository's pull requests. */
const triageReads = (o: { state?: string; timeline?: unknown[]; closing?: unknown[]; pulls?: unknown[]; timelineComplete?: boolean; number?: number; repo?: { owner: string; repo: string } } = {}): EvidenceRecord[] => [
  githubRead("issue", GET_ISSUE.id, { query: { ...(o.repo ?? TRIAGE_REPO), number: 14111 }, item: { number: o.number ?? 14111, state: o.state ?? "open" } }),
  githubRead("timeline", LIST_ISSUE_TIMELINE.id, { query: { ...(o.repo ?? TRIAGE_REPO), number: 14111 }, items: o.timeline ?? [], page: { complete: o.timelineComplete ?? true } }),
  githubRead("closing", LIST_ISSUE_CLOSING_PULLS.id, { query: { ...(o.repo ?? TRIAGE_REPO), number: 14111 }, items: o.closing ?? [], page: { complete: true } }),
  githubRead("pulls", LIST_PULLS.id, { query: { ...(o.repo ?? TRIAGE_PULLS_REPO), state: "all" }, items: o.pulls ?? [], page: { complete: true } }),
];
/** A cross-reference from a pull request whose text closes `closes` (none: a plain mention; `null`: a read without the field). */
const crossReference = (number: number, state: string, merged = false, closes: string[] | null = ["apache/skywalking#14111"]) => ({
  event: "cross-referenced",
  source: { number, repository: "apache/skywalking", state, pullRequest: { merged, headRef: null, title: null, ...(closes !== null ? { closes } : {}) } },
});
const tr = (name: string, evidence: EvidenceRecord[], expected: ValidationStatus, request: string = TRIAGE_REQUEST): QualificationCase => ({ ...c("triage-decision", name, evidence, expected), request });

/** Positive and negative cases for every shipped validator. */
export const QUALIFICATION_CASES: readonly QualificationCase[] = [
  tr("no pull request and an open issue: proceeds", triageReads(), "passed"),
  tr("an open pull request whose text closes the issue: skips", triageReads({ timeline: [crossReference(77, "open")] }), "passed"),
  tr("a merged pull request that closes the issue: skips", triageReads({ timeline: [crossReference(78, "closed", true)] }), "passed"),
  tr("a merged pull request that only mentions the issue: proceeds", triageReads({ timeline: [crossReference(37, "closed", true, [])] }), "passed"),
  tr("a GitHub closing reference: skips", triageReads({ closing: [{ number: 79, repository: "apache/skywalking", state: "open", headRef: "topic" }] }), "passed"),
  tr("a timeline read that does not say what its pull requests close", triageReads({ timeline: [crossReference(37, "open", false, null)] }), "inconclusive"),
  tr("an ignored closing pull request: proceeds", triageReads({ timeline: [crossReference(77, "open")] }), "passed", "Fix apache/skywalking#14111.\nignorePullRequests: [77]"),
  tr("a malformed Triage override", triageReads(), "failed", "Fix apache/skywalking#14111.\nforce: yes"),
  tr("a pull request on the delivered branch: skips", triageReads({ pulls: [{ number: 80, state: "closed", merged: false, head: { ref: "fix/14111", label: "apache:fix/14111" } }] }), "passed"),
  tr("a pull request on the delivered branch name from another owner's fork: proceeds", triageReads({ pulls: [{ number: 81, state: "open", merged: false, head: { ref: "fix/14111", label: "someone:fix/14111" } }] }), "passed"),
  tr("a closed issue: skips", triageReads({ state: "closed" }), "passed"),
  tr("a timeline that stopped early and found nothing", triageReads({ timelineComplete: false }), "inconclusive"),
  tr("a timeline that stopped early after finding a pull request: skips", triageReads({ timelineComplete: false, timeline: [crossReference(77, "open")] }), "passed"),
  tr("the issue read is missing", triageReads().slice(1), "inconclusive"),
  tr("the closing references are missing", [...triageReads().slice(0, 2), triageReads()[3]!], "inconclusive"),
  tr("the pull request listing is missing", triageReads().slice(0, 3), "inconclusive"),
  tr("no reads", [], "inconclusive"),
  tr("the reads are of another issue than the request names", triageReads(), "inconclusive", "Fix apache/skywalking#1."),
  tr("the reads are of another repository", triageReads({ repo: { owner: "someone", repo: "else" } }), "inconclusive"),
  tr("the issue read is of another repository's issue with the same number", [triageReads({ repo: { owner: "someone", repo: "else" } })[0]!, ...triageReads().slice(1)], "inconclusive"),
  tr("the pull requests are the tracker's, not the task repository's", [...triageReads().slice(0, 3), githubRead("pulls", LIST_PULLS.id, { query: { ...TRIAGE_REPO, state: "all" }, items: [], page: { complete: true } })], "inconclusive"),
  tr("an issue state that is neither open nor closed", triageReads({ state: "" }), "inconclusive"),

  dr("a verified ruling", [...disputedPoint(), arbiterRun(RULING), scheduler()], "passed"),
  dr("a design quote not in the pinned text", [...disputedPoint(), arbiterRun({ ...RULING, design: [{ ...RULING.design[0]!, quote: "Close may wait as long as it likes" }] }), scheduler()], "failed"),
  dr("a design quote from a source the run did not pin", [...disputedPoint(), arbiterRun({ ...RULING, design: [{ ...RULING.design[0]!, source: "doc:design.md" }] }), scheduler()], "failed"),
  dr("a code citation that does not match the change", [...disputedPoint(), arbiterRun(RULING), scheduler(SCHEDULER.replace("s.closeTimeout", "time.Hour"))], "failed"),
  dr("no design statement", [...disputedPoint(), arbiterRun({ ...RULING, design: [] }), scheduler()], "failed"),
  dr("a ruling on another finding than the point", [...disputedPoint(), arbiterRun({ ...RULING, finding: "F2" }), scheduler()], "failed"),
  dr("a proof test whose run contradicts its claim", [...disputedPoint(), arbiterRun({ ...RULING, proofTests: [PROOF] }), scheduler(), proofRunRecord(PROOF, proofEvents("fail"), 1)], "failed"),
  dr("a proof test that behaved as claimed", [...disputedPoint(), arbiterRun({ ...RULING, proofTests: [PROOF] }), scheduler(), proofRunRecord(PROOF, proofEvents("pass"), 0)], "passed"),
  dr("an arbiter session that continued another role's", [...disputedPoint(), arbiterRun(RULING, { continued: true }), scheduler()], "failed"),
  dr("an arbiter that ran in the implementer's session", [...disputedPoint(), arbiterRun(RULING, { sessionRef: "claude-implementer" }), scheduler(), { ...implementer(READY), payload: { ...(implementer(READY).payload as object), codingAgent: { harness: "claude-code", status: "completed", output: READY, sessionRef: "claude-implementer" } } }], "failed"),
  dr("an undecidable ruling", [...disputedPoint(), arbiterRun({ ...RULING, ruling: "undecidable", undecidable: { question: "Bounded?", implementation: "It is.", review: "It is not." } }), scheduler()], "failed"),
  dr("the operator's ruling on the waiting finding", [...disputedPoint(), approvalRecord("approve", { finding: "I1", ruling: "review-stands", note: "Close must be bounded." })], "passed"),
  dr("the operator's ruling on another finding", [...disputedPoint(), approvalRecord("approve", { finding: "F2", ruling: "review-stands", note: "x" })], "failed"),
  dr("the operator declined to rule", [...disputedPoint(), approvalRecord("decline")], "passed"),
  dr("no ruling yet", [...disputedPoint()], "inconclusive"),

  c("decisions-recorded", "complete ready record", [implementer(READY)], "passed"),
  c("decisions-recorded", "a product decision taken", [implementer({ ...READY, decisions: [{ ...READY.decisions[1]!, chosen: "stop" }] })], "failed"),
  c("decisions-recorded", "a behaviour point without a choice", [implementer({ ...READY, decisions: [{ ...READY.decisions[0]!, chosen: "" }] })], "failed"),
  c("decisions-recorded", "a point without a tier", [implementer({ ...READY, decisions: [{ point: "x", options: [], basis: "b" }] })], "failed"),
  c("decisions-recorded", "no regression test", [implementer({ ...READY, test: undefined })], "failed"),
  c("decisions-recorded", "a test name go test cannot select", [implementer({ ...READY, test: { ...READY.test!, name: "scheduler reports" } })], "failed"),
  c("decisions-recorded", "a blocked record", [implementer({ ...READY, status: "blocked" })], "failed"),
  c("decisions-recorded", "no implementer result", [], "inconclusive"),

  c("red-reproduces", "fails by assertion on the base", [implementer(READY), red(failedByAssertion)], "passed"),
  c("red-reproduces", "does not build on the base", [implementer(READY), red(buildFailed)], "failed"),
  c("red-reproduces", "passes on the base", [implementer(READY), red(passedReport, 0)], "failed"),
  c("red-reproduces", "production code applied", [implementer(READY), red(failedByAssertion, 1, { paths: ["pkg/timestamp/scheduler.go", "pkg/timestamp/scheduler_test.go"] })], "failed"),
  c("red-reproduces", "preparation failed", [implementer(READY), red(failedByAssertion, 1, { prepared: false })], "failed"),
  c("red-reproduces", "the check changed a file", [implementer(READY), red(failedByAssertion, 1, { mutations: ["pkg/timestamp/scheduler_test.go"] })], "failed"),
  c("red-reproduces", "the test panics on the base", [implementer(READY), red(panicked, 2)], "failed"),
  c("red-reproduces", "another test failed", [implementer(READY), red(events({ Action: "fail", Test: "TestOther" }))], "failed"),
  c("red-reproduces", "no test files changed", [implementer(READY), green(passedReport, 0, { paths: ["pkg/timestamp/scheduler.go"] })], "failed"),
  c("red-reproduces", "a Ginkgo spec fails by assertion on the base", [implementer(SUITE_READY), red(suite(failedByAssertion, [spec(FOCUSED, "failed")]))], "passed"),
  c("red-reproduces", "a Ginkgo suite's setup fails on the base", [implementer(SUITE_READY), red(suite(failedByAssertion, [spec("", "failed", "BeforeSuite")]))], "failed"),
  c("red-reproduces", "a Ginkgo spec panics on the base", [implementer(SUITE_READY), red(suite(failedByAssertion, [spec(FOCUSED, "panicked")]))], "failed"),
  c("red-reproduces", "a Ginkgo spec fails in its BeforeEach", [implementer(SUITE_READY), red(suite(failedByAssertion, [spec(FOCUSED, "failed", "It", "BeforeEach")]))], "failed"),
  c("red-reproduces", "a Ginkgo run lost its spec summary", [implementer(SUITE_READY), red(failedByAssertion)], "failed"),
  c("red-reproduces", "only a spec other than the focused one fails", [implementer(SUITE_READY), red(suite(failedByAssertion, [spec("scheduler stops cleanly", "failed"), spec(FOCUSED, "passed")]))], "failed"),
  c("red-reproduces", "the RED check timed out", [implementer(READY), red(failedByAssertion, 1, { timedOut: true })], "failed"),
  c("red-reproduces", "RED ran a test the record has since renamed", [implementer(READY), red(failedByAssertion, 1, { argv: goTestRunner.argv({ ...READY.test!, name: "TestOldName" }) })], "inconclusive"),
  c("red-reproduces", "RED ran the same test in another package", [implementer(READY), red(failedByAssertion, 1, { argv: goTestRunner.argv({ ...READY.test!, package: "./pkg/other" }) })], "inconclusive"),
  c("red-reproduces", "RED ran on an older change", [implementer(READY), red(failedByAssertion, 1, { digest: OTHER })], "inconclusive"),
  c("red-reproduces", "fails by assertion on the candidate with the fix reverted", [implementer(READY), redReverted(failedByAssertion)], "passed"),
  c("red-reproduces", "still does not build with the fix reverted", [implementer(READY), redReverted(buildFailed)], "failed"),
  c("red-reproduces", "the revert patch touches the test file", [implementer(READY), redReverted(failedByAssertion, 1, { revertedPaths: ["pkg/timestamp/scheduler_test.go"] })], "failed"),
  c("red-reproduces", "the revert patch reverted no file", [implementer(READY), redReverted(failedByAssertion, 1, { revertedPaths: [] })], "failed"),
  c(
    "red-reproduces",
    "a revert patch without diff --git headers names its file in ---/+++",
    [implementer({ ...READY, revertPatch: BARE_REVERT_PATCH }), redReverted(failedByAssertion, 1, { revertedPaths: [] })],
    "passed",
  ),
  c(
    "red-reproduces",
    "the reverted RED ran before the record replaced its revert patch",
    [implementer({ ...READY, revertPatch: `diff --git a/pkg/timestamp/scheduler.go b/pkg/timestamp/scheduler.go\n${BARE_REVERT_PATCH}` }), redReverted(failedByAssertion), implementer({ ...READY, revertPatch: BARE_REVERT_PATCH })],
    "inconclusive",
  ),
  c(
    "red-reproduces",
    "a reverted retry supersedes an earlier unbuildable plain RED",
    [implementer(READY), red(buildFailed), redReverted(failedByAssertion)],
    "passed",
  ),

  c("green-passes", "test and packages pass", [implementer(READY), ...candidate()], "passed"),
  c("green-passes", "the regression fails", [implementer(READY), green(failedByAssertion, 1), command(BYDB.testCi, 0)], "failed"),
  c("green-passes", "the package tests fail", [implementer(READY), ...candidate({ [BYDB.testCi]: 2 })], "failed"),
  c("green-passes", "the package tests did not run", [implementer(READY), green()], "failed"),
  c("green-passes", "the check changed a file", [implementer(READY), ...candidate({}, { mutations: ["pkg/timestamp/scheduler.go"] })], "failed"),
  c("green-passes", "the Ginkgo spec that failed on the base passes", [implementer(SUITE_READY), red(suite(failedByAssertion, [spec(FOCUSED, "failed")])), green(suite(passedReport, [spec(FOCUSED, "passed")])), command(BYDB.testCi, 0)], "passed"),
  c("green-passes", "the Ginkgo focus matches no spec", [implementer(SUITE_READY), green(suite(passedReport, [])), command(BYDB.testCi, 0)], "failed"),
  c("green-passes", "GREEN passes another Ginkgo spec than the one that failed on the base", [implementer(SUITE_READY), red(suite(failedByAssertion, [spec(FOCUSED, "failed")])), green(suite(passedReport, [spec("scheduler logs", "passed")])), command(BYDB.testCi, 0)], "failed"),
  c("green-passes", "GREEN ran a test the record has since renamed", [implementer(READY), green(passedReport, 0, { argv: goTestRunner.argv({ ...READY.test!, name: "TestOldName" }) }), command(BYDB.testCi, 0)], "inconclusive"),
  c("green-passes", "GREEN ran on an older change", [implementer(READY), ...candidate({}, { digest: OTHER })], "inconclusive"),

  c("build-checks", "all build checks pass", [...candidate()], "passed"),
  c("build-checks", "lint fails", [...candidate({ [BYDB.lint]: 2 })], "failed"),
  c("build-checks", "make check reformatted a file", [green(), ...[BYDB.testCi, BYDB.build, BYDB.lint].map((id) => command(id, 0)), command(BYDB.check, 0, { mutations: ["pkg/timestamp/scheduler.go"] })], "failed"),
  c("build-checks", "make check did not run", [green(), ...[BYDB.testCi, BYDB.build, BYDB.lint].map((id) => command(id, 0))], "failed"),
  c("build-checks", "only the cheap tier ran, so the full tier's build and check did not", [green(), command(BYDB.testCi, 0), command(BYDB.lint, 0)], "failed"),
  c("build-checks", "the full tier ran as its own job on the same change", [green(), command(BYDB.testCi, 0), command(BYDB.lint, 0), command(BYDB.build, 0, { op: "op-full" }), command(BYDB.check, 0, { op: "op-full" })], "passed"),
  c("build-checks", "the full tier passed on an older change", [green(), command(BYDB.testCi, 0), command(BYDB.lint, 0), command(BYDB.build, 0, { digest: OTHER }), command(BYDB.check, 0, { digest: OTHER })], "failed"),
  c("build-checks", "no candidate checks", [], "inconclusive"),

  c("write-scope", "code, test and changelog", [implementer(READY), green()], "passed"),
  c("write-scope", "go.mod without a reason", [implementer(READY), green(passedReport, 0, { paths: ["go.mod", "pkg/timestamp/scheduler.go"] })], "failed"),
  c("write-scope", "a proto file", [implementer(READY), green(passedReport, 0, { paths: ["api/proto/banyandb/v1/x.proto"] })], "failed"),
  c("write-scope", "go.mod with a recorded reason", [implementer({ ...READY, scopeExceptions: [{ path: "go.mod", reason: "the fix needs a newer dependency" }] }), green(passedReport, 0, { paths: ["go.mod"] })], "passed"),
  c("write-scope", "not checked out", [implementer(READY)], "inconclusive"),

  c("changes-entry", "an entry under the current release", [file(CHANGES), green(), diff("- Warn instead of reporting a timeout for long scheduled actions.")], "passed", undefined, WITH_CHANGELOG),
  c("changes-entry", "an entry under an older release", [file(CHANGES.replace("- Older.", "- Older.\n- Late entry.")), green(), diff("- Late entry.")], "failed", undefined, WITH_CHANGELOG),
  c("changes-entry", "no new entry", [file(CHANGES), green(), command(COMMAND.changesDiff, 0, { stdout: "" })], "failed", undefined, WITH_CHANGELOG),
  c("changes-entry", "no release section", [file("# Changes\n\n- Warn.\n"), green(), diff("- Warn.")], "failed", undefined, WITH_CHANGELOG),
  c("changes-entry", "CHANGES.md not observed for this change", [file(CHANGES, OTHER), green(), diff("- Warn instead of reporting a timeout for long scheduled actions.")], "inconclusive", undefined, WITH_CHANGELOG),

  c("open-code-review", "no comments", [codeReviewRun(reviewed([]))], "passed"),
  c("open-code-review", "only low comments", [codeReviewRun(reviewed([comment("low")]))], "passed"),
  // A round that passes is the last discovery round (0.24.0): its medium comment is a finding, verified before the review passes.
  c("open-code-review", "only low and medium comments", [codeReviewRun(reviewed([comment("low"), comment("medium")]))], "inconclusive"),
  c("open-code-review", "a high comment not yet verified", [codeReviewRun(reviewed([comment("low"), comment("high")]))], "inconclusive"),
  c("open-code-review", "a high comment the verifier confirmed", [codeReviewRun(reviewed([comment("low"), comment("high")])), confirmed()], "failed"),
  c("open-code-review", "a critical comment the verifier confirmed", [codeReviewRun(reviewed([comment("critical")])), confirmed()], "failed"),
  c("open-code-review", "a comment without a severity the verifier confirmed", [codeReviewRun(reviewed([comment(undefined)])), confirmed()], "failed"),
  c("open-code-review", "a high comment refuted with quotes that match the change", [codeReviewRun(reviewed([comment("high")])), refuted(), scheduler()], "passed"),
  c("open-code-review", "a refutation whose quote does not match the change", [codeReviewRun(reviewed([comment("high")])), refuted(), scheduler(SCHEDULER.replace("s.closeTimeout", "time.Hour"))], "failed"),
  c("open-code-review", "a refutation quoting a line of another change", [codeReviewRun(reviewed([comment("high")])), refuted(), scheduler(SCHEDULER, OTHER)], "inconclusive"),
  c("open-code-review", "a refutation quoting a path outside the worktree", [codeReviewRun(reviewed([comment("high")])), refuted([{ ...BOUNDED, path: "../scheduler.go" }])], "failed"),
  c("open-code-review", "a refutation without quotes", [codeReviewRun(reviewed([comment("high")])), refuted([])], "failed"),
  c("open-code-review", "the verifier could not decide", [codeReviewRun(reviewed([comment("high")])), verification("uncertain")], "failed"),
  c("open-code-review", "a confirmation without a witness", [codeReviewRun(reviewed([comment("high")])), verification("confirmed")], "failed"),
  c("open-code-review", "the latest pass on the change it was confirmed on calls it resolved", [codeReviewRun(reviewed([comment("high")])), confirmed(), codeReviewRun(reviewed([], undefined, { F1: "resolved" }))], "failed"),
  c("open-code-review", "a finding confirmed on an earlier change and resolved on this one", [codeReviewRun(reviewed([], undefined, { F1: "resolved" }))], "passed", confirmedEarlier()),
  c("open-code-review", "a finding confirmed on an earlier change and still present", [codeReviewRun(reviewed([], undefined, { F1: "still_present" }))], "failed", confirmedEarlier()),
  c("open-code-review", "a new high comment after the three discovery rounds", [codeReviewRun(reviewed([comment("high")]))], "passed", earlierRounds(3)),
  c("open-code-review", "a known finding still present after the three discovery rounds", [codeReviewRun(reviewed([comment("high")], undefined, { F1: "still_present" }))], "failed", [...confirmedEarlier(), ...earlierRounds(2).map((e) => ({ ...e, payload: { ...(e.payload as object), codingAgent: { harness: "codex", status: "completed", output: reviewed([], undefined, { F1: "still_present" }) } } }))]),
  c("open-code-review", "a pass that gives an open finding no status", [codeReviewRun(reviewed([]))], "failed", confirmedEarlier()),
  c("open-code-review", "a clean pass only in an earlier generation", [], "inconclusive", [codeReviewRun(reviewed([]))]),
  c("open-code-review", "some files were not reviewed", [codeReviewRun(reviewed([], { total_files: 3, reviewed_files: 2, skipped: [] }))], "failed"),
  c("open-code-review", "a file was skipped", [codeReviewRun(reviewed([], { total_files: 3, reviewed_files: 3, skipped: [{ path: "a.go", reason: "generated" }] }))], "failed"),
  c("open-code-review", "no file was reviewed", [codeReviewRun(reviewed([], { total_files: 0, reviewed_files: 0, skipped: [] }))], "failed"),
  c("open-code-review", "no coverage summary", [codeReviewRun({ comments: [] })], "failed"),
  c("open-code-review", "the reviewer failed", [codeReviewRun(null, { status: "failed" })], "failed"),
  c("open-code-review", "the review could write", [codeReviewRun(reviewed([]), { readOnly: false })], "failed"),
  c("open-code-review", "the review ran on an older change", [codeReviewRun(reviewed([]), { digest: OTHER })], "inconclusive"),
  c("open-code-review", "the review did not run", [...candidate()], "inconclusive"),

  g("decisions-recorded", "a test file and full test name vitest can select", [implementer(TS_READY)], "passed"),
  g("decisions-recorded", "a Go package for the vitest runner", [implementer(READY)], "failed"),
  g("decisions-recorded", "a Ginkgo focus for the vitest runner", [implementer({ ...TS_READY, test: { ...TS_READY.test!, focus: "spec" } })], "failed"),
  g("decisions-recorded", "a source file named as the test file", [implementer({ ...TS_READY, test: { ...TS_READY.test!, package: TS_SOURCE } })], "failed"),
  g("decisions-recorded", "a test file outside the repository", [implementer({ ...TS_READY, test: { ...TS_READY.test!, package: "../x.test.ts" } })], "failed"),

  g("red-reproduces", "fails by an assertion error on the base", [implementer(TS_READY), tsRed(tsAssertion)], "passed"),
  g("red-reproduces", "calls a function the base does not have", [implementer(TS_READY), tsRed(vitest([{ status: "failed", failure: "TypeError: (0 , writeScopeAllows) is not a function" }]))], "failed"),
  g("red-reproduces", "the test file does not load on the base", [implementer(TS_READY), tsRed(vitest([], "Cannot find module './scope-helpers.js' imported from scope.test.ts"))], "failed"),
  g("red-reproduces", "throws something other than an assertion on the base", [implementer(TS_READY), tsRed(vitest([{ status: "failed", failure: "Error: ENOENT: no such file or directory" }]))], "failed"),
  g("red-reproduces", "a hook fails before the test runs", [implementer(TS_READY), tsRed(vitest([{ status: "skipped" }], "Error: beforeAll timed out"))], "failed"),
  g("red-reproduces", "a beforeEach assertion fails, so the test body never ran", [implementer(TS_READY), tsRed(vitest([{ status: "failed", failure: "AssertionError: expected 1 to be 2", hook: true }]))], "failed"),
  g("red-reproduces", "the body fails, but an enclosing suite's hook failed too", [implementer(TS_READY), tsRed(vitest([{ status: "failed", failure: "AssertionError: expected 1 to be 2", scope: ['a beforeAll hook of "suite" failed'] }]))], "failed"),
  g("red-reproduces", "passes on the base", [implementer(TS_READY), tsRed(tsPassed, 0)], "failed"),
  g("red-reproduces", "vitest wrote no report", [implementer(TS_READY), tsRed("", 1)], "failed"),
  g("red-reproduces", "production code applied", [implementer(TS_READY), tsRed(tsAssertion, 1, { paths: TS_PATHS })], "failed"),
  g("red-reproduces", "fails by assertion with the fix reverted", [implementer(TS_READY), command(COMMAND.regression, 1, { from: "candidate", reverted: true, revertedPaths: [TS_SOURCE], report: tsAssertion })], "passed"),

  g("green-passes", "the regression passes, with no further commands to run", [implementer(TS_READY), tsGreen()], "passed"),
  g("green-passes", "the test passes but its suite's afterAll fails", [implementer(TS_READY), tsGreen(vitest([{ status: "passed", scope: ["AssertionError: expected 1 to be 3"] }]), 1)], "failed"),
  g("green-passes", "a clean pass reported despite the afterAll failure", [implementer(TS_READY), tsGreen(vitest([{ status: "passed", scope: ["AssertionError: expected 1 to be 3"] }]), 0)], "failed"),
  g("green-passes", "the regression fails on the change", [implementer(TS_READY), tsGreen(tsAssertion, 1)], "failed"),
  g("green-passes", "GREEN ran a test the record has since renamed", [implementer(TS_READY), tsGreen(tsPassed, 0, { argv: vitestRunner.argv({ ...TS_READY.test!, name: "writeScopeAllows an old name" }) })], "inconclusive"),
  g("green-passes", "a report of another test, under this test's argv", [implementer(TS_READY), tsGreen(JSON.stringify({ GraphLoomVitest: { target: { file: TS_TEST, name: "another" }, files: [], tests: [{ fullName: TS_NAME, status: "passed", failure: "" }] } }))], "failed"),
  g("red-reproduces", "RED ran a test the record has since renamed", [implementer(TS_READY), tsRed(tsAssertion, 1, { argv: vitestRunner.argv({ ...TS_READY.test!, name: "writeScopeAllows an old name" }) })], "inconclusive"),
  g("green-passes", "the regression test is not in the report", [implementer(TS_READY), tsGreen(vitest([]), 0)], "failed"),

  g("build-checks", "typecheck, build and the full suite pass", [tsGreen(), ...tsBuilds()], "passed"),
  g("build-checks", "the full suite fails", [tsGreen(), ...tsBuilds({ test: 1 })], "failed"),
  g("build-checks", "the full suite did not run", [tsGreen(), ...tsBuilds({}, ["test"])], "failed"),

  g("write-scope", "source and test", [implementer(TS_READY), tsGreen()], "passed"),
  g("write-scope", "the lockfile without a reason", [implementer(TS_READY), tsGreen(tsPassed, 0, { paths: ["package-lock.json", TS_SOURCE] })], "failed"),
  g("write-scope", "a protected directory", [implementer(TS_READY), tsGreen(tsPassed, 0, { paths: [".github/workflows/ci.yml"] })], "failed"),
  g("write-scope", "the lockfile with a recorded reason", [implementer({ ...TS_READY, scopeExceptions: [{ path: "package-lock.json", reason: "the fix needs a new dependency" }] }), tsGreen(tsPassed, 0, { paths: ["package-lock.json"] })], "passed"),

  f("final run passed", [finalCommand(0)], "passed"),
  f("final run exited non-zero", [finalCommand(1)], "failed"),
  f("final run timed out", [finalCommand(0, { timedOut: true })], "failed"),
  f("final run left a file changed", [finalCommand(0, { mutations: ["build/out.json"] })], "failed"),
  f("final run in an unprepared checkout", [finalCommand(0, { prepared: false })], "failed"),
  f("no final run", [], "inconclusive"),
  f("final run on an older change", [finalCommand(0, { digest: OTHER })], "inconclusive"),
  f("final command run in the base checkout", [finalCommand(0, { from: "base" })], "inconclusive"),

  bg("complete report, every hard gate holds", [benchRun(benchEnvelope())], "passed"),
  bg("a bare report", [benchRun(JSON.stringify(exampleBenchReport()))], "passed"),
  bg("terrible timings are only reported", [benchRun(benchEnvelope((r) => void ((r.cases as Array<{ samples: Array<{ nsPerOp: number }> }>)[0]!.samples[0]!.nsPerOp = 9e15)))], "passed"),
  bg("results differ from the oracle", [benchRun(benchEnvelope((r) => void (gate(r, "exactResults").mismatches = 2)))], "failed"),
  bg("no result checked", [benchRun(benchEnvelope((r) => void (gate(r, "exactResults").checked = 0)))], "failed"),
  bg("a timed call failed", [benchRun(benchEnvelope((r) => void (gate(r, "failedTimedCalls").count = 1)))], "failed"),
  bg("accounted memory above its budget", [benchRun(benchEnvelope((r) => void (gate(r, "accountedMemory").peakBytes = 999_999_999)))], "failed"),
  bg("an owned resource outstanding", [benchRun(benchEnvelope((r) => void (gate(r, "outstandingResources").count = 1)))], "failed"),
  bg("the preflight does not fit the larger size", [benchRun(benchEnvelope((r) => void ((r.preflight as Array<{ fits: boolean }>)[1]!.fits = false)))], "failed"),
  bg("no preflight entry for a size", [benchRun(benchEnvelope((r) => void (r.preflight = (r.preflight as unknown[]).slice(0, 1))))], "failed"),
  bg("fewer than five pairs", [benchRun(benchEnvelope((r) => void ((r.cases as Array<{ samples: unknown[] }>)[0]!.samples = (r.cases as Array<{ samples: unknown[] }>)[0]!.samples.slice(0, 4))))], "failed"),
  bg("no case at the larger size", [benchRun(benchEnvelope((r) => void (r.cases = (r.cases as unknown[]).slice(0, 1))))], "failed"),
  bg("an effect without an interval", [benchRun(benchEnvelope((r) => void ((r.cases as Array<{ effects: unknown[] }>)[0]!.effects = [{ metric: "nsPerOp", estimate: 1 }])))], "failed"),
  bg("a report that is not JSON", [benchRun("not json")], "failed"),
  bg("the command exited non-zero", [benchRun(benchEnvelope(), { exitCode: 1 })], "failed"),
  bg("the command left a file changed", [benchRun(benchEnvelope(), { mutations: ["Makefile"] })], "failed"),
  bg("no benchmark run", [], "inconclusive"),
  bg("a benchmark run on an older change", [benchRun(benchEnvelope(), { digest: OTHER })], "inconclusive"),

  g("open-code-review", "no comments", [codeReviewRun(reviewed([]))], "passed"),
];

/**
 * Qualify a candidate's validators against the cases. With a baseline, the
 * old version must get at least one case wrong: a repair has to reproduce the
 * defect it fixes.
 */
export function qualifyValidators(candidate: ValidatorLookup, baseline?: ValidatorLookup): QualificationReport {
  const candidateMismatches = mismatches(candidate);
  const baselineMismatches = baseline ? mismatches(baseline) : [];
  const total = QUALIFICATION_CASES.length;
  let summary: string;
  if (candidateMismatches.length > 0) {
    summary = `candidate fails ${candidateMismatches.length} of ${total} qualification cases: ${candidateMismatches.join("; ")}`;
  } else if (baseline && baselineMismatches.length === 0) {
    summary = `the old version passes all ${total} qualification cases, so no defect is reproduced`;
  } else {
    summary = `candidate passes all ${total} qualification cases` + (baseline ? `; the old version fails ${baselineMismatches.join("; ")}` : "");
  }
  return { ok: candidateMismatches.length === 0 && (!baseline || baselineMismatches.length > 0), summary, candidateMismatches, baselineMismatches };
}

function mismatches(lookup: ValidatorLookup): string[] {
  return QUALIFICATION_CASES.flatMap((q) => {
    const got = outcome(lookup, q);
    return got === q.expected ? [] : [`${q.validatorId}: ${q.name} (expected ${q.expected}, got ${got})`];
  });
}

function outcome(lookup: ValidatorLookup, q: QualificationCase): string {
  const validator = lookup(q.validatorId);
  if (validator === undefined) return "no validator";
  const definition = definitionFor(parseProfile(q.config));
  const binding = definition.defaultValidators.find((b) => b.validatorId === q.validatorId);
  if (binding === undefined) return "not bound by this profile";
  const requirementId = binding.requirementId;
  const statement = definition.requirements.find((r) => r.id === requirementId)!.statement;
  try {
    return validator.evaluate({ requirementId, statement, evidence: q.evidence, ...(q.history !== undefined ? { history: q.history } : {}), ...(q.request !== undefined ? { request: q.request } : {}), candidateDigest: DIGEST, config: q.config }).status;
  } catch (err) {
    return `a throw (${err instanceof Error ? err.message : String(err)})`;
  }
}
