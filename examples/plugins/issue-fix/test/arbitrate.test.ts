// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * issue-fix 0.17.0: Fix ⇄ Review as edges and the supervisor-only Arbitrate
 * (docs/design-issue-fix-graph.md, "Arbitrate"). A small controller stand-in
 * walks the graph over a live path and side visits as the controller does
 * (docs/design-graph-topology.md §4, §5): forward moves, reentries along
 * edges with a correction each, `enter` and the leave along an out-edge, and
 * receipts that name the evidence they accepted, so the findings ledger and
 * the validators see rulings exactly as a run shows them.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { assertGraphDefinition, checkoutWriteProblem, type AgentSessionView, type EvidenceRecord, type GraphDecision, type JobSpec, type Receipt, type RunView, type StageAttempt, type SuperviseSpec } from "@graphloom/sdk";
import {
  acceptedRulingSources,
  applyFixerRead,
  approvedFindings,
  chronological,
  checkRuling,
  createGraph,
  createIssue,
  designConflicts,
  emptyIssueTable,
  findingLedger,
  findingTestBatchJob,
  formatJob,
  formatOutcome,
  formatPath,
  formattersFor,
  lintersFor,
  GRAPH_VERSION,
  issueFileJson,
  needsReproduction,
  parseProfile,
  parseReproduction,
  parseVerification,
  VERIFICATION_SCHEMA,
  verificationInstruction,
  pinnedTexts,
  pullRequestDescription,
  QUALIFICATION_CASES,
  qualifyValidators,
  shippedProfile,
  testingGuidance,
  validatorById,
  regressionArgv,
  regressionState,
  testBatch,
  vitestArgv,
  writtenJson,
  type ArbiterResult,
  type DecisionRecord,
  type IssueTable,

} from "../src/index.js";
import { rehearsal } from "../src/rehearsal.js";

const here = path.dirname(fileURLToPath(import.meta.url));
import { assignedAspect, changeReport, groundworkAnswer, PLUGIN_ROOT, wholeHunk, withAspect } from "./review-stub.js";
/** The shipped profile, for a repository that also keeps a changelog the change must add to. */
const BANYANDB: unknown = { ...(shippedProfile("banyandb") as Record<string, unknown>), changelog: { path: "CHANGES.md", rule: "first-release-section-entry" } };
const PROFILE = parseProfile(BANYANDB);
const ISSUE = 14111;
const TEST = "TestStatus";
const SCHEDULER = "pkg/timestamp/scheduler.go";
const SCHEDULER_TEST = "pkg/timestamp/scheduler_test.go";
const BASE_FILES: Record<string, string> = {
  [SCHEDULER]: "package timestamp\n\nfunc Status(minutes int, running bool) string {\n\tif minutes >= generatedLimit {\n\t\treturn \"timed out\"\n\t}\n\treturn \"ok\"\n}\n",
  "CHANGES.md": "# Changes by Version\n\n## 0.12.0\n\n### Bug Fixes\n\n- Older fix.\n",
};
const FIXED = "package timestamp\n\nfunc Status(minutes int, running bool) string {\n\tif minutes >= generatedLimit {\n\t\tif running {\n\t\t\treturn \"running\"\n\t\t}\n\t\treturn \"timed out\"\n\t}\n\treturn \"ok\"\n}\n";
const TEST_FILE = 'package timestamp\n\nimport "testing"\n\nfunc TestStatus(t *testing.T) {\n\tif Status(generatedLimit, true) != "running" {\n\t\tt.Fatal("not running")\n\t}\n}\n';
/** A revert patch undoing the fix in the scheduler, as an implementer's `pinReverts` gives it. */
const SCHEDULER_REVERT = `diff --git a/${SCHEDULER} b/${SCHEDULER}\n--- a/${SCHEDULER}\n+++ b/${SCHEDULER}\n@@ -4,3 +4,6 @@\n \tif minutes >= generatedLimit {\n+\t\tif running {\n+\t\t\treturn "running"\n+\t\t}\n`;
const CHANGES = "# Changes by Version\n\n## 0.12.0\n\n### Bug Fixes\n\n- Report a long-running action as running.\n- Older fix.\n";

const RECORD: DecisionRecord = {
  status: "ready",
  title: "Report long-running actions as running",
  summary: "Status reports running at the limit while the action runs.",
  change: "Status reports a still-running action at the limit as running.",
  test: { package: "./pkg/timestamp", name: TEST, expectedValueSource: "the issue's comment: report it as running" },
  productionCaller: "pkg/timestamp.Status",
  decisions: [],
  openQuestions: [],
};
const events = (...lines: object[]) => lines.map((l) => JSON.stringify(l)).join("\n");
const report = (name: string, outcome: "pass" | "fail") =>
  events({ Action: "run", Test: name }, ...(outcome === "fail" ? [{ Action: "output", Test: name, Output: "x_test.go:6: assertion failed\n" }] : []), { Action: outcome, Test: name }, { Action: outcome, Package: "p" });

/** The test a regression argv runs, as the stand-in reads it back: a vitest test's file and full name, or a Go test's name. */
const ranTest = (argv: string[]): { vitest: boolean; file: string; name: string } => {
  const i = argv.lastIndexOf("regression");
  if (argv.at(-1)?.includes("GraphLoomRegressionReporter") === true) return { vitest: true, file: argv[i + 1] ?? "", name: argv[i + 2] ?? "" };
  return { vitest: false, file: argv[i + 3] ?? "", name: (argv[i + 2] ?? "").replace(/^\^|\$$/g, "") };
};
/** The vitest runner's reduced report for one test. */
const vitestReport = (file: string, name: string, outcome: "pass" | "fail") =>
  JSON.stringify({
    GraphLoomVitest: {
      target: { file, name },
      files: [{ name: file, status: outcome, message: "" }],
      tests: [{ fullName: name, status: outcome === "pass" ? "passed" : "failed", failure: outcome === "pass" ? "" : "AssertionError: expected false to be true", hook: false, scope: [] }],
    },
  });
/** A report for whatever test `argv` runs, in its runner's format. */
const reportFor = (argv: string[], outcome: "pass" | "fail", goName?: string) => {
  const t = ranTest(argv);
  return t.vitest ? vitestReport(t.file, t.name, outcome) : report(goName ?? t.name, outcome);
};

const FINDING = { path: SCHEDULER, start_line: 4, end_line: 9, category: "bug", severity: "high", content: "Status reports an action still running at the limit as running, which callers cannot tell from in-time.", evidence: "A caller polling during a long backup sees running past the limit." };
const SECOND = { path: SCHEDULER_TEST, start_line: 5, end_line: 8, category: "test", severity: "high", content: "No test case covers a negative elapsed time.", evidence: "Status(-1, false) reports ok.", distinct: true };
const SUMMARY = { total_files: 3, reviewed_files: 3, skipped: [] };
const pass = (comments: object[] = [], prior: Array<[string, string]> = []) => ({ comments, prior: prior.map(([finding, status]) => ({ finding, status, reason: `${finding} ${status}` })), summary: SUMMARY });
const verdict = (finding: string, v: string, extra: Record<string, unknown> = {}) => ({ finding, verdict: v, reason: `${v} by the verifier`, quotes: v === "confirmed" ? [{ path: SCHEDULER, line: 5, text: "if running {" }] : [], designLevel: false, designBasis: "", ruling: "", ...extra });
const DESIGN_LEVEL = (finding = "F1") => verdict(finding, "confirmed", { designLevel: true, designBasis: "Whether a caller must tell running from in-time at the limit is the issue's design call." });
const COMMENT = "A running backup is not an error; report it as running.";
const ruling = (over: Partial<ArbiterResult> = {}): ArbiterResult => ({
  finding: "F1",
  ruling: "implementation-stands",
  summary: "The thread asks that a running action be reported as running, which the change does.",
  design: [{ source: "comment:1", quote: "A running backup is not an error", says: "A running action is reported as running." }],
  code: [{ path: SCHEDULER, line: 5, quote: "if running {" }],
  proofTests: [],
  undecidable: { question: "", implementation: "", review: "" },
  ...over,
});

type Reply = { output: unknown; status?: string; files?: Record<string, string>; issues?: (file: IssueFile) => void };
interface IssueFile {
  issues: Array<Record<string, unknown> & { id: string; status: string; history: object[] }>;
}
type Supervisor = (input: { trigger: "supervise" | "settled"; reason: string; view: RunView; offers?: SuperviseSpec["offers"] }) => GraphDecision["action"] | "return";

interface Scenario {
  results: Record<string, Reply[]>;
  supervisor?: Supervisor[];
  /** Outcomes of proof tests by test name. */
  proofs?: Record<string, "pass" | "fail">;
  /**
   * Outcomes of behavioral findings' regression tests by test name: on the reviewed change with the test added (red,
   * default fail), on the change (green, default pass), and on the change with a revert patch applied (reverted,
   * default fail).
   */
  findingTests?: Record<string, { red?: "pass" | "fail"; green?: "pass" | "fail"; reverted?: "pass" | "fail" }>;
  /** How a finding's regression test misbehaves in this job, by its name: its package does not build, it times out, or it passes leaving a file changed. */
  testTrouble?: (name: string, job: JobSpec) => "build-failed" | "timeout" | "mutates" | undefined;
  /** Regression test jobs whose checkout fails before any command runs, as the controller's checkout reports it. */
  testJobFails?: (job: JobSpec) => boolean;
  /** The operator's answer to a stop for a design ruling, in order. */
  approvals?: Array<{ decision: "approve" | "decline"; inputs?: Record<string, string>; reason?: string }>;
  /** GREEN's regression outcome for each candidate-checks run (1-based), when not a pass. */
  greenFails?: number[];
  profile?: unknown;
  corrections?: number;
  maxSteps?: number;
  /** `RunView.resumeCommand`, as the controller gives it for a run its launcher manages. */
  resumeCommand?: string;
  /** What the profile's formatter makes of a file (pin-format-* commands); `undefined` from it fails the formatter. */
  format?: (text: string) => string | undefined;
  /** What the profile's linter does to a test file (pin-format-lint-* commands): the file it leaves, its exit code and its output. */
  lint?: (text: string) => { text?: string; exitCode?: number; output?: string; spawnError?: string };
  /** The operator's answers to a blocked record's question, in order. */
  answers?: string[];
  /** Revert patches that do not apply to the candidate: the controller records git's message, and no command runs. */
  revertFails?: (patch: string) => boolean;
  /** The base moves once, conflicting in this file; the resolver then writes these bytes. */
  conflict?: { path: string; resolved: string };
  /** The operator's answers to a stop for a pinned regression test, in order. */
  pinApprovals?: Array<{ decision: "approve" | "decline"; inputs?: Record<string, string>; reason?: string }>;
}

const digestOf = (files: Record<string, string>): string => {
  const changed = Object.entries(files)
    .filter(([p, b]) => !p.startsWith(".graphloom/") && BASE_FILES[p] !== b)
    .sort(([a], [b]) => a.localeCompare(b));
  return changed.length === 0 ? "base" : `d-${createHash("sha256").update(JSON.stringify(changed)).digest("hex").slice(0, 10)}`;
};

/** The controller, as far as these flows need it. */
function simulate(s: Scenario, endsAt?: (reason: string) => boolean) {
  const config = s.profile ?? BANYANDB;
  const definition = createGraph().describe(config);
  assertGraphDefinition(definition);
  const evidence: EvidenceRecord[] = [];
  const receipts: Receipt[] = [];
  const sessions: AgentSessionView[] = [];
  const jobs: JobSpec[] = [];
  const decisions: GraphDecision[] = [];
  const supervised: Array<{ trigger: string; reason: string; offers?: SuperviseSpec["offers"] }> = [];
  const files: Record<string, string> = { ...BASE_FILES };
  const used: Record<string, number> = {};
  const attempts: Record<string, number> = {};
  const openAttempt: Record<string, boolean> = {};
  const approvals = [...(s.approvals ?? [])];
  const pinApprovals = [...(s.pinApprovals ?? [])];
  const answers = [...(s.answers ?? [])];
  const supervisor = [...(s.supervisor ?? [])];
  let pathVisits: StageAttempt[] = [{ stageId: "fix", attempt: 1 }];
  attempts.fix = 1;
  let side: StageAttempt | undefined;
  let current: StageAttempt = { stageId: "fix", attempt: 1 };
  let generation = 1;
  let seq = 0;
  let deliveries = 0;
  let privateState: string | undefined;
  let candidates = 0;
  let moved = false;
  const budgets = { agentInvocations: 64, jobs: 200, decisions: 400, corrections: s.corrections ?? 8 };
  const next = <T>(contract: string): T => {
    const list = s.results[contract] ?? [];
    const i = used[contract] ?? 0;
    used[contract] = i + 1;
    if (list.length === 0) throw new Error(`no reply for ${contract}`);
    return list[Math.min(i, list.length - 1)] as T;
  };
  const digest = () => digestOf(files);
  const push = (kind: EvidenceRecord["kind"], payload: Record<string, unknown>, job?: JobSpec, op = `op-${seq + 1}`, withDigest = true): EvidenceRecord => {
    const e: EvidenceRecord = {
      ref: `ev-${++seq}`,
      kind,
      generation,
      ...(withDigest ? { candidateDigest: digest() } : {}),
      ...(job?.resultSchema !== undefined ? { resultSchema: job.resultSchema } : {}),
      payload:
        job === undefined
          ? payload
          : { ...payload, producer: { operationId: op, stageId: job.stageId, attempt: attempts[job.stageId] ?? 1, purpose: job.purpose, readOnly: job.readOnly === true, kind: job.kind, ...(job.executor !== undefined ? { executorId: job.executor.id } : {}), ...(job.tag !== undefined ? { tag: job.tag } : {}) } },
    };
    evidence.push(e);
    return e;
  };
  push("command", { command: { id: "ocr", argv: ["sh"], exitCode: 0, stdoutTail: "/opt/ocr\n", stderrTail: "" }, environment: { phase: "preflight" } }, undefined, "env", false);
  push("command", { command: { id: "issue-fix", argv: ["sh"], exitCode: 0, stdoutTail: `plugin-root=${PLUGIN_ROOT}\ngo-root=\n`, stderrTail: "" }, environment: { phase: "preflight" } }, undefined, "env", false);
  // The change listing the review's groundwork reads: every changed file, a modified one changed on every line.
  const listing = (): string =>
    changeReport(
      Object.keys(files)
        .filter((p) => !p.startsWith(".graphloom/") && BASE_FILES[p] !== files[p])
        .sort()
        .map((p) => (BASE_FILES[p] === undefined ? { path: p, status: "?" as const } : { path: p, status: "M" as const, hunks: [wholeHunk(files[p]!)] })),
      (p) => files[p],
    );
  const onPath = (id: string) => pathVisits.some((v) => v.stageId === id);
  const forward = (id: string) => {
    if (side !== undefined && side.stageId === id) return;
    if (onPath(id)) return;
    if (side !== undefined) throw new Error(`the graph acted for ${id} while the side visit of ${side.stageId} is open`);
    const tail = pathVisits.at(-1)!.stageId;
    if (!definition.edges!.some((e) => e.from === tail && e.to === id)) throw new Error(`undeclared edge ${tail} → ${id}`);
    attempts[id] = (attempts[id] ?? 0) + 1;
    pathVisits = [...pathVisits, { stageId: id, attempt: attempts[id]! }];
  };
  const reenter = (id: string) => {
    if (budgets.corrections <= 0) throw new Error("corrections budget exhausted");
    budgets.corrections -= 1;
    attempts[id] = (attempts[id] ?? 0) + 1;
    const at = pathVisits.findIndex((v) => v.stageId === id);
    pathVisits = [...pathVisits.slice(0, at), { stageId: id, attempt: attempts[id]! }];
    openAttempt[id] = true;
    current = { stageId: id, attempt: attempts[id]! };
    generation += 1;
  };
  const leave = (id: string) => {
    if (!definition.edges!.some((e) => e.from === side!.stageId && e.to === id)) throw new Error(`undeclared edge ${side!.stageId} → ${id}`);
    openAttempt[side!.stageId] = false;
    side = undefined;
    if (onPath(id)) reenter(id);
    else {
      forward(id);
      current = pathVisits.at(-1)!;
    }
  };
  const ask = (trigger: "supervise" | "settled", reason: string, view: RunView, offers?: SuperviseSpec["offers"]): void => {
    supervised.push({ trigger, reason, ...(offers !== undefined ? { offers } : {}) });
    for (;;) {
      const step = supervisor.shift();
      if (step === undefined) throw new Error(`the supervisor has no decision for ${trigger}: ${reason}`);
      const action = step({ trigger, reason, view, ...(offers !== undefined ? { offers } : {}) });
      if (action === "return") return;
      if (action.type === "enter") {
        if (side !== undefined) throw new Error("enter while a side visit is open");
        attempts[action.enter.stageId] = (attempts[action.enter.stageId] ?? 0) + 1;
        side = { stageId: action.enter.stageId, attempt: attempts[action.enter.stageId]! };
        openAttempt[side.stageId] = true;
        current = side;
      } else if (action.type === "reenter") {
        if (side !== undefined) leave(action.reenter.stageId);
        else reenter(action.reenter.stageId);
      } else throw new Error(`unscripted supervisor action ${action.type}`);
    }
  };
  const visible = (d: string) => {
    const seen = new Set<string>();
    return evidence
      .filter((e) => e.candidateDigest === undefined || e.candidateDigest === d)
      .reverse()
      .filter((e) => {
        const key = e.kind === "file" ? `file:${String((e.payload as { path?: unknown }).path)}` : undefined;
        if (key === undefined) return true;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .reverse();
  };
  const identity = (r: Receipt) => (r.requirementId === "decisions-recorded" ? true : r.candidateDigest === digest());
  const view = (step: number): RunView => ({
    runId: "run",
    ...(s.resumeCommand !== undefined ? { resumeCommand: s.resumeCommand } : {}),
    task: { request: `Fix apache/skywalking#${ISSUE}.`, repo: "../banyandb" },
    current,
    receipts: receipts.map((r) => ({ ...r, valid: r.valid && identity(r) })),
    evidence: structuredClone(evidence),
    outstanding: [],
    budgets: { ...budgets },
    validatorBindings: definition.defaultValidators,
    generation,
    stateRevision: step,
    activeVersion: `issue-fix@${GRAPH_VERSION}`,
    config,
    candidateDigest: digest(),
    topology: { start: "fix", terminal: ["review"], edges: definition.edges!, implicit: false, path: structuredClone(pathVisits), ...(side !== undefined ? { sideVisit: { ...side } } : {}) },
    ...(sessions.length > 0 ? { agentSessions: structuredClone(sessions) } : {}),
    ...(privateState !== undefined ? { privateState } : {}),
    ...(Object.values(openAttempt).some(Boolean) ? { openAttempt: { ...openAttempt } } : {}),
  });

  const run = (job: JobSpec, op: string) => {
    jobs.push(job);
    forward(job.stageId);
    current = side?.stageId === job.stageId ? side : (pathVisits.find((v) => v.stageId === job.stageId) ?? current);
    const input = job.input as { commands?: Array<{ id: string; argv: string[] }> };
    if (job.executor?.id === "graphloom.github/get-issue") {
      push("other", { github: { item: { number: ISSUE, title: "Scheduler reports long actions as timed out", state: "open", url: "u", labels: [], body: "Backups over five minutes log action timed out." } } }, job, op);
      return;
    }
    if (job.executor?.id === "graphloom.github/list-issue-comments") {
      push("other", { github: { items: [{ author: "maintainer", createdAt: "2026-09-01", body: COMMENT }], page: { complete: true } } }, job, op);
      return;
    }
    if (job.kind === "agent" && job.resultSchema === "integration-resolution-v1") {
      files[s.conflict!.path] = s.conflict!.resolved;
      push("other", { codingAgent: { harness: "claude-code", status: "completed", output: { status: "resolved", summary: "kept both", files: [] } } }, job, op);
      return;
    }
    if (job.kind === "agent" && job.resultSchema === "issue-acceptance-v1") {
      // The independent acceptance reader of the delivery finds the issue's items met unless a scenario says otherwise.
      push("other", { codingAgent: { harness: "claude-code", status: "completed", output: { items: [{ requirement: "The issue's one required behaviour.", verdict: "met", evidence: "pkg/timestamp/scheduler.go:90" }] } } }, job, op);
      return;
    }
    if (job.kind === "agent") {
      // A review pass of the maintainability or security aspect is clean unless the scenario scripts it.
      const aspect = job.resultSchema === "code-review-v3" ? assignedAspect((job.input as { assignment: string }).assignment) : undefined;
      const own = aspect === "maintainability" || aspect === "security" ? `code-review-v3:${aspect}` : undefined;
      const reply: Reply =
        own !== undefined
          ? (s.results[own] ?? []).length > 0
            ? next<Reply>(own)
            : { output: { contract: "dedupe-1", comments: [], prior: [], summary: SUMMARY } }
          : next<Reply>(job.resultSchema!);
      if (aspect !== undefined) reply.output = withAspect(reply.output, aspect);
      for (const [p, b] of Object.entries(reply.files ?? {})) files[p] = b;
      if (reply.issues !== undefined) {
        const file = JSON.parse(files[".graphloom/issues.json"]!) as IssueFile;
        reply.issues(file);
        files[".graphloom/issues.json"] = JSON.stringify(file);
      }
      if (job.purpose === "work") openAttempt[job.stageId] = false;
      const sessionRef = `${(job.input as { harness: string }).harness}-${job.continueFrom ?? op}`;
      push("other", { codingAgent: { harness: (job.input as { harness: string }).harness, status: reply.status ?? "completed", output: reply.output, sessionRef, continued: job.continueFrom !== undefined } }, job, op);
      sessions.push({ operationId: op, stageId: job.stageId, attempt: attempts[job.stageId] ?? 1, generation, dispatchKey: job.jobId ?? `${job.purpose}:${job.executor!.id}`, executorId: job.executor!.id, status: "ok", ...(job.continueFrom !== undefined ? { continuedFrom: job.continueFrom } : {}) });
      return;
    }
    const checkout = job.checkout;
    if (checkout !== undefined) {
      const changed = Object.keys(files).filter((p) => !p.startsWith(".graphloom/") && BASE_FILES[p] !== files[p]);
      const written = "write" in checkout && checkout.write !== undefined ? checkout.write.map((w) => ({ path: w.path, digest: `sha256:${createHash("sha256").update(w.content, "utf8").digest("hex")}`, bytes: Buffer.byteLength(w.content) })) : undefined;
      // A revert patch applied to the candidate: the paths it touches, as the controller's checkout record lists them.
      const revertPatch = checkout.from === "candidate" ? checkout.revertPatch : undefined;
      const reverted = revertPatch !== undefined ? { reverted: true, revertedPaths: [...new Set([...revertPatch.matchAll(/^\+\+\+ b\/(.+)$/gm)].map((m) => m[1]!))] } : {};
      if (revertPatch !== undefined && s.revertFails?.(revertPatch) === true) {
        push("other", { checkout: { from: "candidate", base: "base-sha", commit: `c-${op}`, paths: changed, prepared: false, mutations: [], phase: "run", revertError: "error: patch failed", revertPatch } }, job, op);
        return;
      }
      const green = checkout.from === "candidate" && input.commands!.some((c) => c.id === "regression");
      if (green) candidates += 1;
      if (s.testJobFails?.(job) === true) {
        push("other", { executorFailure: { operationId: op, stageId: job.stageId, attempt: 1, executor: null, status: "failed", summary: "checkout failed: cannot write a test: the checkout already has a file there" } }, job, op, false);
        return;
      }
      let formatted: string | undefined;
      // A file one command leaves changed is on every later command's record too.
      const mutations: string[] = [];
      for (const c of input.commands!) {
        let exitCode = 0;
        let timedOut = false;
        let text: string | undefined;
        let stdoutTail = "";
        let spawnError: string | undefined;
        if (c.id === "pin-format-write" || c.id === "pin-format-lint-write") {
          formatted = c.argv[5];
        } else if (/^pin-format-lint-\d+$/.test(c.id)) {
          const r = s.lint?.(formatted ?? "") ?? {};
          formatted = r.text ?? formatted;
          exitCode = r.exitCode ?? 0;
          stdoutTail = r.output ?? "";
          spawnError = r.spawnError;
        } else if (c.id === "pin-format-read" || c.id === "pin-format-lint-read") {
          text = formatted ?? "";
        } else if (c.id.startsWith("pin-format-")) {
          const out = s.format !== undefined && formatted !== undefined ? s.format(formatted) : formatted;
          if (out === undefined) {
            push("command", { command: { id: c.id, argv: c.argv, exitCode: 2, stdoutTail: "", stderrTail: "syntax error" }, checkout: { from: checkout.from, base: "base-sha", commit: `c-${op}`, paths: changed, prepared: true, mutations: [], phase: "run", ...(written !== undefined ? { written } : {}) } }, job, op);
            break;
          }
          formatted = out;
        } else if (c.id === "regression") {
          const fails = checkout.from === "base" || (s.greenFails ?? []).includes(candidates);
          text = reportFor(c.argv, fails ? "fail" : "pass");
          exitCode = fails ? 1 : 0;
        } else if (c.id.startsWith("finding-test")) {
          const entry = Object.entries(s.findingTests ?? {}).find(([n]) => c.argv.join(" ").includes(n));
          const outcome = written !== undefined ? (entry?.[1].red ?? "fail") : revertPatch !== undefined ? (entry?.[1].reverted ?? "fail") : (entry?.[1].green ?? "pass");
          text = ranTest(c.argv).vitest ? reportFor(c.argv, outcome) : report(entry?.[0] ?? /Test[A-Za-z0-9_]+/.exec(c.argv.join(" "))?.[0] ?? "TestUnknown", outcome);
          exitCode = outcome === "fail" ? 1 : 0;
          const trouble = s.testTrouble?.(ranTest(c.argv).name, job);
          if (trouble === "mutates") mutations.push("testdata/golden.txt");
          else if (trouble !== undefined) {
            text = trouble === "build-failed" ? events({ Action: "build-fail", ImportPath: "p" }) : "";
            exitCode = 1;
            timedOut = trouble === "timeout";
          }
        } else if (c.id === "proof-test") {
          const name = c.argv.at(-2) === undefined ? "" : (job.checkout as { write: Array<{ path: string }> }).write[0]!.path;
          const t = Object.entries(s.proofs ?? {}).find(([n]) => c.argv.join(" ").includes(n));
          const outcome = t?.[1] ?? "pass";
          text = ranTest(c.argv).vitest ? reportFor(c.argv, outcome) : report(t?.[0] ?? name, outcome);
          exitCode = outcome === "fail" ? 1 : 0;
        }
        const stdout = c.id === "changes-diff" ? "+- Report a long-running action as running.\n" : stdoutTail;
        push(
          "command",
          {
            command: { id: c.id, argv: c.argv, exitCode, ...(timedOut ? { timedOut } : {}), stdoutTail: stdout, stderrTail: "", ...(spawnError !== undefined ? { spawnError } : {}), ...(text !== undefined ? { report: { text, truncated: false } } : {}) },
            checkout: { from: checkout.from, base: "base-sha", commit: `c-${op}`, paths: checkout.from === "base" ? (checkout as { paths: string[] }).paths : changed, prepared: true, mutations: [...mutations], phase: "run", ...reverted, ...(written !== undefined ? { written } : {}) },
          },
          job,
          op,
        );
      }
      return;
    }
    for (const c of input.commands!) {
      if (c.id === "issues-write") {
        files[".graphloom/issues.json"] = writtenJson(c.argv)!;
        push("command", { command: { id: c.id, argv: c.argv, exitCode: 0, stdoutTail: "written\n", stderrTail: "" } }, job, op);
      } else if (c.id === "issues-read") {
        const file = files[".graphloom/issues.json"];
        push("command", { command: { id: c.id, argv: c.argv, exitCode: 0, stdoutTail: file === undefined ? "missing\n" : "present\n", stderrTail: "", ...(file !== undefined ? { report: { text: file, truncated: false } } : {}) } }, job, op);
      } else if (groundworkAnswer(c, (p) => files[p], listing) !== undefined) {
        const r = groundworkAnswer(c, (p) => files[p], listing)!;
        push("command", { command: { id: c.id, argv: c.argv, exitCode: r.exitCode ?? 0, stdoutTail: r.stdout ?? "", stderrTail: r.stderr ?? "", ...(r.report !== undefined ? { report: { text: r.report, truncated: false } } : {}) } }, job, op);
      } else {
        push("command", { command: { id: c.id, argv: c.argv, exitCode: 0, stdoutTail: c.id === "deliver" ? `cafe${++deliveries}000000\n` : "", stderrTail: "", ...(c.id === "deliver" ? { report: { text: c.argv.slice(7 + Number(c.argv[6])).join(""), truncated: false } } : {}) } }, job, op);
      }
    }
  };

  const max = s.maxSteps ?? 200;
  for (let step = 0; step < max; step += 1) {
    const v = view(step);
    const decision = createGraph().advance(v);
    decisions.push(decision);
    if (decision.privateState !== undefined) privateState = decision.privateState;
    const action = decision.action;
    const op = `op-${step}`;
    if (action.type === "dispatch") run(action.job, op);
    // A batch settles its jobs in index order, as the controller does.
    else if (action.type === "dispatch_batch") action.jobs.forEach((job, i) => run(job, `${op}#${i}`));
    else if (action.type === "observe") {
      for (const p of action.observe.paths ?? []) push("file", { path: p, bytes: files[p] ?? "" });
    } else if (action.type === "refresh_base") {
      // The controller's refresh of the run's base: here the remote has not moved since the run started, or moved once.
      forward(action.refreshBase.stageId);
      if (s.conflict !== undefined && !moved) {
        moved = true;
        files[s.conflict.path] = "<<<<<<< ours\nours\n=======\ntheirs\n>>>>>>> theirs\n";
        push("other", { schema: "run-base-refresh-v1", stageId: action.refreshBase.stageId, source: "remote", remote: "origin", branch: "main", head: "base-2", previous: "base-sha", base: "base-2", rebase: true, moved: true, behind: false, fastForward: true, incoming: [], incomingTotal: 1, conflicts: [{ path: s.conflict.path, ours: "+ours", theirs: "+theirs" }], conflictTotal: 1, fetchedAt: "t" });
      } else push("other", { schema: "run-base-refresh-v1", stageId: action.refreshBase.stageId, source: "remote", remote: "origin", branch: "main", head: "base-sha", previous: "base-sha", base: "base-sha", rebase: action.refreshBase.rebase === true, moved: false, behind: false, fastForward: true, incoming: [], incomingTotal: 0, conflicts: [], conflictTotal: 0, fetchedAt: "t" });
    } else if (action.type === "validate") {
      const id = action.validate.stageId;
      forward(id);
      const stage = definition.stages.find((x) => x.id === id)!;
      const d = digest();
      const results = stage.requirementIds.map((requirementId) => {
        const binding = definition.defaultValidators.find((b) => b.requirementId === requirementId)!;
        const result = validatorById(binding.validatorId)!.evaluate({
          requirementId,
          statement: "s",
          evidence: visible(d),
          history: evidence.filter((e) => e.candidateDigest !== undefined && e.candidateDigest !== d),
          candidateDigest: d,
          config,
          request: v.task.request,
          receipts: v.receipts,
          validatorBindings: definition.defaultValidators,
        });
        return { requirementId, binding, result };
      });
      const failure = results.find((r) => r.result.status !== "passed");
      openAttempt[id] = false;
      if (failure !== undefined) throw new Error(`validate ${id} failed: ${failure.requirementId}: ${failure.result.reason}`);
      for (const r of results) {
        for (const old of receipts) if (old.requirementId === r.requirementId) old.valid = false;
        receipts.push({ id: `rcpt-${receipts.length + 1}`, stageId: id, requirementId: r.requirementId, validatorBinding: r.binding, candidateFingerprint: "fp", evidenceRefs: visible(d).map((e) => e.ref), valid: true, candidateDigest: d });
      }
      if (side?.stageId === id) ask("settled", results.map((r) => r.result.reason).join("; "), view(step));
    } else if (action.type === "reenter") {
      if (side !== undefined) throw new Error("the graph reentered while a side visit is open");
      const tail = pathVisits.at(-1)!.stageId;
      if (action.reenter.stageId !== tail && !definition.edges!.some((e) => e.from === tail && e.to === action.reenter.stageId)) throw new Error(`undeclared edge ${tail} → ${action.reenter.stageId}`);
      reenter(action.reenter.stageId);
    } else if (action.type === "supervise" && endsAt?.(action.supervise.reason) !== true) {
      ask("supervise", action.supervise.reason, v, action.supervise.offers);
    } else if (action.type === "stop" && action.stop.reason === "regression test pin needs the operator" && pinApprovals.length > 0) {
      const a = pinApprovals.shift()!;
      generation += 1;
      push("other", { type: "operator-approval", approvalId: "regression-test", decision: a.decision, files: [], ...(a.inputs !== undefined ? { inputs: a.inputs } : {}), ...(a.reason !== undefined ? { reason: a.reason } : {}), operator: "maintainer", at: "t", generation }, undefined, "op-pin-approval", false);
    } else if (action.type === "stop" && action.stop.question !== undefined && answers.length > 0) {
      generation += 1;
      push("other", { type: "operator-answer", decision: "answer", questionId: action.stop.question.id, question: action.stop.question.text, text: answers.shift()!, operator: "maintainer", at: "t", generation }, undefined, "op-answer", false);
    } else if (action.type === "stop" && action.stop.reason === "design ruling needs the operator" && approvals.length > 0) {
      const a = approvals.shift()!;
      generation += 1;
      push("other", { type: "operator-approval", approvalId: "design-ruling", decision: a.decision, files: [], ...(a.inputs !== undefined ? { inputs: a.inputs } : {}), ...(a.reason !== undefined ? { reason: a.reason } : {}), operator: "maintainer", at: "t", generation }, undefined, "op-approval", false);
    } else {
      const deliver = jobs.find((j) => (j.input as { commands?: Array<{ id: string }> }).commands?.[0]?.id === "deliver");
      const body = deliver !== undefined ? (() => {
        const argv = (deliver.input as { commands: Array<{ argv: string[] }> }).commands[0]!.argv;
        return argv.slice(7 + Number(argv[6])).join("");
      })() : undefined;
      return { decision, decisions, jobs, evidence, receipts, supervised, path: pathVisits.map((p) => p.stageId), side, budgets, files, body, ledger: findingLedger(evidence, { receipts, bindings: definition.defaultValidators, profile: parseProfile(config) }) };
    }
  }
  throw new Error(`the graph did not finish in ${max} steps`);
}

const PLAN_AND_FIX = (files: Record<string, string> = {}): Reply[] => [
  { output: RECORD },
  { output: RECORD, files: { [SCHEDULER]: FIXED, [SCHEDULER_TEST]: TEST_FILE, "CHANGES.md": CHANGES, ...files } },
];
const enter: Supervisor = () => ({ type: "enter", enter: { stageId: "arbitrate", reason: "a design conflict" } });
const back: Supervisor = () => "return";
const leaveTo = (to: string): Supervisor => () => ({ type: "reenter", reenter: { stageId: to, reason: `leave to ${to}` } });
const assignmentOf = (job: JobSpec) => (job.input as { assignment: string }).assignment;
const arbiterJobs = (jobs: JobSpec[]) => jobs.filter((j) => j.stageId === "arbitrate" && j.kind === "agent");

describe("issue-fix 0.17.0 topology", () => {
  it("declares Triage → Fix ⇄ Review as edges and the supervisor-only Arbitrate with its approval and contracts", async () => {
    const d = createGraph().describe(BANYANDB);
    expect(() => assertGraphDefinition(d)).not.toThrow();
    // The graph's version comes from its one source of truth, which `release.sh prepare` may bump (docs/design-release.md §3).
    expect(d.version).toBe(GRAPH_VERSION);
    expect(d.stages.find((s) => s.id === "arbitrate")).toEqual({ id: "arbitrate", name: "Arbitrate", requirementIds: ["design-ruling"], entry: "supervisor", maxVisits: 6, enterWhenOffered: true });
    expect(d.edges).toEqual([
      { from: "triage", to: "fix" },
      { from: "fix", to: "review" },
      { from: "review", to: "fix" },
      // 0.32.0: Integrate after Review, and its way back to Fix.
      { from: "review", to: "integrate" },
      { from: "integrate", to: "fix" },
      { from: "arbitrate", to: "fix" },
      { from: "arbitrate", to: "review" },
    ]);
    expect(d).toMatchObject({ start: "triage", terminal: ["triage", "integrate"] });
    expect(d.approvals).toEqual([
      {
        id: "design-ruling",
        stageId: "arbitrate",
        description: "Rule on a design question the arbiter could not decide",
        inputs: [
          { name: "finding", pattern: "[FI][0-9]+", required: true, description: "The design point the blocker names (F<n> or I<n>)" },
          { name: "ruling", pattern: "implementation-stands|review-stands", required: true, description: "Which design stands" },
          { name: "note", description: "The design basis, in a sentence or two" },
        ],
      },
      // 0.30.0: a pinned regression test the change cannot keep together with the repository's checks.
      {
        id: "regression-test",
        stageId: "fix",
        description: "Take the change's version of a pinned regression test the change cannot keep together with the repository's checks, once it fails by assertion with the finding's fix reverted and passes with it (decline: keep the pinned bytes)",
        inputs: [
          // 0.34.0: one finding or several, separated by commas.
          { name: "finding", pattern: "[FI][0-9]+(,[FI][0-9]+)*", required: true, description: "The finding(s) whose regression test the blocker names (F<n> or I<n>), several separated by commas" },
          { name: "note", description: "Why, in a sentence or two; the implementer and the pull request are told" },
        ],
      },
    ]);
    expect(d.resultContracts!.map((c) => [c.name, c.evidenceKind])).toEqual([
      // 0.20.0: only anchors Triage's receipt to its last read.
      ["triage-read-v1", "other"],
      ["decision-record-v2", "other"],
      ["finding-verification-v2", "other"],
      ["code-review-v3", "other"],
      ["design-ruling-v1", "other"],
      // 0.18.0: the implementer's failing tests for behavioral findings, before it fixes them.
      ["finding-reproduction-v1", "other"],
      // 0.30.0: the independent check of an arbiter's proof tests against the profile's testing rules.
      ["proof-rules-v1", "other"],
      // 0.32.0: how a resolver settled the conflicts of carrying the change onto a moved base.
      ["integration-resolution-v1", "other"],
      ["issue-acceptance-v1", "other"],
    ]);
    expect(d.requirements.find((r) => r.id === "code-review")!.prerequisiteRequirementIds).toEqual(["design-ruling"]);
    expect(d.defaultValidators.filter((b) => ["code-review", "design-ruling"].includes(b.requirementId))).toEqual([
      { requirementId: "code-review", validatorId: "open-code-review", version: "4" },
      { requirementId: "design-ruling", validatorId: "design-ruling", version: "1" },
    ]);
    // maxVisits follows review.maxRulings: three more points the operator rules on after the cap.
    expect(createGraph().describe({ ...(BANYANDB as object), review: { ...(BANYANDB as { review: object }).review, maxRulings: 0 } }).stages.at(-1)!.maxVisits).toBe(3);
    const manifest = JSON.parse(await readFile(path.join(here, "../graphloom.manifest.json"), "utf8")) as { sdkProtocol: number; version: string };
    expect(manifest).toMatchObject({ sdkProtocol: 2, version: GRAPH_VERSION });
    const pkg = JSON.parse(await readFile(path.join(here, "../package.json"), "utf8")) as { version: string };
    expect(pkg.version).toBe(GRAPH_VERSION);
  });

  it("defaults and checks the arbiter's profile fields, and every shipped profile sets the arbiter", () => {
    const minimal = structuredClone(BANYANDB) as { harnesses: Record<string, string>; review: Record<string, unknown> };
    delete minimal.harnesses.arbiter;
    delete minimal.review.arbiter;
    const p = parseProfile(minimal);
    expect(p.roles.arbiter).toBe("codex");
    expect(p.arbiter).toEqual({ model: "gpt-6-astra", effort: "high" });
    expect(p.maxRulings).toBe(3);
    for (const name of ["banyandb", "banyandb-ql", "canopy", "graphloom"] as const) {
      const raw = shippedProfile(name) as { harnesses: { arbiter?: string }; review: { arbiter?: object } };
      expect(raw.harnesses.arbiter, name).toBe("codex");
      expect(raw.review.arbiter, name).toEqual({ model: "gpt-6-astra", effort: "high" });
    }
    expect(() => parseProfile({ ...minimal, review: { ...minimal.review, maxRulings: 62 } })).toThrow(/maxRulings/);
    expect(() => parseProfile({ ...minimal, review: { ...minimal.review, arbiter: { effort: "high" } } })).toThrow(/review.arbiter.model/);
    expect(() => parseProfile({ ...minimal, harnesses: { ...minimal.harnesses, arbiter: "gpt" } })).toThrow(/harnesses.arbiter/);
    expect(() => parseProfile({ ...minimal, review: { ...minimal.review, principles: { path: "../x.md" } } })).toThrow(/principles.path/);
  });
});

describe("a design conflict the review raises", () => {
  const scenario = (arbiter: Reply[], extra: Partial<Scenario> = {}): Scenario => ({
    results: {
      "decision-record-v2": PLAN_AND_FIX(),
      "code-review-v3": [{ output: pass([FINDING]) }, { output: pass([], [["F1", "still_present"]]) }, { output: pass() }],
      "finding-verification-v2": [{ output: { verdicts: [DESIGN_LEVEL()] } }],
      "design-ruling-v1": arbiter,
    },
    supervisor: [enter, back, leaveTo("review"), back],
    ...extra,
  });

  it("hands over from Review, rules implementation-stands, and Review's next pass is given the ruling (arbitrate-review)", () => {
    const sim = simulate(scenario([{ output: ruling() }]));
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(sim.path).toEqual(["fix", "review", "integrate"]);
    // A design-level confirmation is disputed, never sent to Fix: no implementer run after the first.
    expect(sim.jobs.filter((j) => j.purpose === "work")).toHaveLength(1);
    const handover = sim.supervised[0]!;
    expect(handover.trigger).toBe("supervise");
    expect(handover.reason).toContain("I1 pkg/timestamp/scheduler.go:4-9");
    expect(handover.reason).toContain("the verifier judged it at the design level: Whether a caller must tell running from in-time");
    expect(handover.reason).toContain("enter arbitrate from Review");
    // The instruction leads, so a reader that clips the reason keeps it.
    expect(handover.reason.startsWith("Design conflict without a ruling (I1): enter arbitrate from Review so the independent arbiter rules on I1")).toBe(true);
    // The offer is data the controller enforces: Arbitrate is entered on it, and a stop is refused until it is.
    const offered = sim.decisions.find((d) => d.action.type === "supervise")!.action as { supervise: SuperviseSpec };
    expect(offered.supervise.offers).toEqual([{ stageId: "arbitrate", reason: expect.stringContaining("1 design conflict(s) without a ruling (I1)"), requiredBeforeStop: true }]);
    // The arbiter: a fresh read-only review job on the profile's arbiter harness, model and effort.
    const [arbiter] = arbiterJobs(sim.jobs);
    expect(JSON.stringify(arbiter)).toContain("You cannot run them in this session");
    expect(arbiter).toMatchObject({ jobId: "arbiter", purpose: "review", readOnly: true, resultSchema: "design-ruling-v1", input: { harness: "codex", harnessOptions: { model: "gpt-6-astra", effort: "high" } } });
    expect(arbiter!.continueFrom).toBeUndefined();
    // The point is pinned first, the citation observed before the validation.
    const pointJob = sim.jobs.find((j) => j.stageId === "arbitrate" && j.kind === "command")!;
    expect((pointJob.input as { commands: Array<{ argv: string[] }> }).commands[0]!.argv.at(-1)).toBe("F1");
    expect(sim.supervised[1]).toMatchObject({ trigger: "settled" });
    expect(sim.supervised[1]!.reason).toContain("leave along arbitrate → review");
    // Review ran again on the same change, and its pass was told the ruling.
    // The correctness sweep (a pass and a second one while F1 was disputed), maintainability, security; after the ruling, one pass of every aspect.
    const passes = sim.jobs.filter((j) => j.stageId === "review" && j.purpose === "review");
    expect(passes.map((j) => assignedAspect(assignmentOf(j)))).toEqual(["correctness", "correctness", "maintainability", "security", "all"]);
    expect(assignmentOf(passes[4]!)).toContain("Design rulings that hold in this run");
    expect(assignmentOf(passes[4]!)).toContain("R1 on I1: implementation-stands");
    // The ledger: R1 dismissed F1, its issue dismissed by the arbiter.
    expect(sim.ledger.rulings.map((r) => [r.id, r.finding, r.decision, r.decider.kind])).toEqual([["R1", "F1", "implementation-stands", "arbiter"]]);
    const issue = sim.ledger.issues.issues.find((i) => i.id === "I1")!;
    expect(issue).toMatchObject({ status: "dismissed", ruling: "R1" });
    expect(issue.history.at(-1)).toMatchObject({ actor: "arbiter", from: null, to: "dismissed" });
    // The pull request's Design rulings section.
    expect(sim.body).toContain("## Design rulings");
    expect(sim.body).toContain("**R1** on I1: `implementation-stands`, decided by an independent arbiter (Codex, gpt-6-astra)");
    expect(sim.body).toContain('Design (comment:1): "A running backup is not an error"');
    expect(sim.body).toContain("Code: pkg/timestamp/scheduler.go:5 `if running {`");
    // Leaving to Review was a reentry: one correction.
    expect(sim.budgets.corrections).toBe(7);
  });

  it("gives the conflict resolver, then the acceptance reader, the ruling settled before them (#617)", () => {
    const sim = simulate(scenario([{ output: ruling() }], { conflict: { path: SCHEDULER, resolved: `${FIXED}\n// from the new base\n` } }));
    expect(sim.decision.action, JSON.stringify(sim.decision.action).slice(0, 500)).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const at = (schema: string) => sim.jobs.findIndex((j) => j.resultSchema === schema);
    expect(at("integration-resolution-v1")).toBeGreaterThan(at("design-ruling-v1"));
    expect(at("issue-acceptance-v1")).toBeGreaterThan(at("integration-resolution-v1"));
    for (const schema of ["integration-resolution-v1", "issue-acceptance-v1"]) {
      const text = assignmentOf(sim.jobs[at(schema)]!);
      expect(text, schema).toContain("Design rulings settled earlier in this run. They bind");
      expect(text, schema).toContain("R1 on I1: implementation-stands");
      expect(text, schema).toContain(COMMENT);
    }
  });

  it("revises once, continuing the arbiter's own session, when a citation does not match", () => {
    const wrong = ruling({ code: [{ path: SCHEDULER, line: 5, quote: "return \"never written\"" }] });
    const sim = simulate(scenario([{ output: wrong }, { output: ruling() }]));
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const [first, revision] = arbiterJobs(sim.jobs);
    expect(revision!.continueFrom).toBeDefined();
    expect(assignmentOf(revision!)).toContain("Your ruling did not verify");
    expect(assignmentOf(revision!)).toContain("code citation 1's quote is not within three lines of pkg/timestamp/scheduler.go:5");
    expect(first!.continueFrom).toBeUndefined();
  });

  it("asks the operator after a second failure, with the question, both cases and the two commands", () => {
    const wrong = ruling({ design: [{ source: "comment:1", quote: "nothing the thread says", says: "x" }] });
    const sim = simulate(scenario([{ output: wrong }]));
    expect(arbiterJobs(sim.jobs)).toHaveLength(2);
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "design ruling needs the operator", retryable: false } });
    const blocker = (sim.decision.action as { stop: { blocker: string } }).stop.blocker;
    expect(blocker).toContain("did not verify after one revision");
    expect(blocker).toContain("graphloom resume run --approve design-ruling --input finding=F1 --input ruling=review-stands");
    expect(blocker).toContain("graphloom resume run --decline design-ruling");
    expect(sim.side).toMatchObject({ stageId: "arbitrate" });
  });

  it("names the run's own resume command in the blocker: a hub run's is the hub's", () => {
    const wrong = ruling({ design: [{ source: "comment:1", quote: "nothing the thread says", says: "x" }] });
    const sim = simulate({ ...scenario([{ output: wrong }]), resumeCommand: "graphloom hub resume s-1" });
    const blocker = (sim.decision.action as { stop: { blocker: string } }).stop.blocker;
    expect(blocker).toContain("Rule on it: graphloom hub resume s-1 --approve design-ruling --input finding=F1 --input ruling=review-stands");
    expect(blocker).toContain("graphloom hub resume s-1 --decline design-ruling");
    expect(blocker).not.toContain("graphloom resume");
  });

  const undecidable = ruling({ ruling: "undecidable", design: [], code: [], undecidable: { question: "Must a caller tell running at the limit from in-time?", implementation: "The thread asks for running.", review: "A caller cannot tell." } });

  it("waits on the operator for an undecidable point, and an approval for that finding settles it (undecidable → approve)", () => {
    const s = scenario([{ output: undecidable }], { approvals: [{ decision: "approve", inputs: { finding: "F1", ruling: "review-stands", note: "The status must tell a caller the action is past its limit." } }], supervisor: [enter, back, leaveTo("fix"), back] });
    // Back in Fix the implementer addresses the finding, and the next pass finds it resolved.
    s.results["decision-record-v2"] = [...PLAN_AND_FIX(), { output: RECORD, files: { [SCHEDULER]: `${FIXED}// tells a caller the action is past its limit\n` } }];
    s.results["code-review-v3"] = [{ output: pass([FINDING]) }, { output: pass([], [["F1", "still_present"]]) }, { output: pass([], [["I1", "resolved"]]) }];
    const sim = simulate(s);
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(sim.decisions.some((d) => d.action.type === "stop" && d.action.stop.reason === "design ruling needs the operator" && d.action.stop.blocker.includes("Must a caller tell running"))).toBe(true);
    expect(sim.body).toContain("**R1** on I1: `review-stands`, decided by the operator (maintainer). The status must tell a caller the action is past its limit.");
    // The operator's review-stands ruling sent the run back to Fix with the finding confirmed and the ruling as its witness.
    expect(sim.ledger.rulings.map((r) => [r.id, r.decision, r.decider.kind])).toEqual([["R1", "review-stands", "operator"]]);
    const fixes = sim.jobs.filter((j) => j.purpose === "work");
    expect(fixes.length).toBeGreaterThan(1);
    expect(assignmentOf(fixes[1]!)).toContain("R1 on I1: review-stands, decided by the operator (maintainer)");
    expect(assignmentOf(fixes[1]!)).toContain("The finding stands: fix it; it cannot be contested again.");
  });

  it("stops again when the approval names another finding than the one waiting", () => {
    const sim = simulate(scenario([{ output: undecidable }], { approvals: [{ decision: "approve", inputs: { finding: "F7", ruling: "review-stands", note: "x" } }] }));
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "design ruling needs the operator" } });
    expect((sim.decision.action as { stop: { blocker: string } }).stop.blocker).toContain("the operator's approval names I7, but the design point waiting is I1");
  });

  it("asks the operator again, saying what is missing, for an approval of the point with no ruling; the newer complete approval then settles it", () => {
    // An approval recorded before the approval declared its inputs required (finding only): the run's evidence can hold one.
    const s = scenario([{ output: undecidable }], {
      approvals: [
        { decision: "approve", inputs: { finding: "F1" } },
        { decision: "approve", inputs: { finding: "F1", ruling: "review-stands", note: "The status must tell a caller the action is past its limit." } },
      ],
      supervisor: [enter, back, leaveTo("fix"), back],
    });
    s.results["decision-record-v2"] = [...PLAN_AND_FIX(), { output: RECORD, files: { [SCHEDULER]: `${FIXED}// tells a caller the action is past its limit\n` } }];
    s.results["code-review-v3"] = [{ output: pass([FINDING]) }, { output: pass([], [["F1", "still_present"]]) }, { output: pass([], [["I1", "resolved"]]) }];
    const sim = simulate(s);
    const stops = sim.decisions.filter((d) => d.action.type === "stop" && d.action.stop.reason === "design ruling needs the operator");
    expect(stops).toHaveLength(2);
    const again = (stops[1]!.action as { stop: { blocker: string; retryable: boolean } }).stop;
    expect(again.blocker).toContain("the operator's approval of design-ruling on I1 gives no ruling (--input ruling=review-stands or --input ruling=implementation-stands)");
    expect(again.blocker).toContain("Rule on it: graphloom resume run --approve design-ruling --input finding=F1 --input ruling=review-stands");
    expect(again.retryable).toBe(false);
    // Never validated on the incomplete approval: the graph asked instead of failing the validator over and over.
    const between = sim.decisions.slice(sim.decisions.indexOf(stops[0]!), sim.decisions.indexOf(stops[1]!));
    expect(between.some((d) => d.action.type === "validate" && d.action.validate.stageId === "arbitrate")).toBe(false);
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(sim.ledger.rulings.map((r) => [r.id, r.decision, r.decider.kind])).toEqual([["R1", "review-stands", "operator"]]);
  });

  it("defers a declined point: it no longer blocks, and the pull request lists it as an open design question", () => {
    const sim = simulate(scenario([{ output: undecidable }], { approvals: [{ decision: "decline", reason: "A product question for the maintainers." }] }));
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(sim.ledger.deferred.map((d) => d.finding)).toEqual(["F1"]);
    expect(sim.ledger.issues.issues.find((i) => i.id === "I1")).toMatchObject({ status: "deferred" });
    expect(sim.body).toContain("## Open design questions");
    expect(sim.body).toContain("- I1: Must a caller tell running at the limit from in-time?");
    expect(sim.body).toContain("The operator: A product question for the maintainers.");
  });

  it("sends every point to the operator once the run holds review.maxRulings arbiter rulings", () => {
    const capped = { ...(BANYANDB as object), review: { ...(BANYANDB as { review: object }).review, maxRulings: 0 } };
    const sim = simulate(scenario([{ output: ruling() }], { profile: capped }));
    expect(arbiterJobs(sim.jobs)).toHaveLength(0);
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "design ruling needs the operator" } });
    expect((sim.decision.action as { stop: { blocker: string } }).stop.blocker).toContain("its review.maxRulings of 0");
  });
});

describe("a design conflict the fixer raises", () => {
  /** Round 1 confirms F1 and F2; the graph sends Fix back; the fixer fixes I1 and contests I2. */
  const contest = (note = 'The issue scopes the change to long actions: "Backups over five minutes log action timed out."') => (file: IssueFile) => {
    const i1 = file.issues.find((i) => i.id === "I1")!;
    const i2 = file.issues.find((i) => i.id === "I2")!;
    i1.history.push({ actor: "fixer", from: i1.status, to: "fixed", note: "Fixed at scheduler.go:5." });
    i1.status = "fixed";
    i2.history.push({ actor: "fixer", from: i2.status, to: "design-conflict", note });
    i2.status = "design-conflict";
  };
  const PROOF = { path: "pkg/timestamp/arbiter_proof_test.go", name: "TestArbiterNegative", content: "package timestamp\n", expect: "fail" as const, shows: "Status(-1, false) is ok." };
  const SECOND_CITE = [{ path: SCHEDULER_TEST, line: 5, quote: "func TestStatus(t *testing.T) {" }];
  const scenario = (arbiter: ArbiterResult, after: Reply[], reviews: object[], supervisor: Supervisor[], extra: Partial<Scenario> = {}): Scenario => ({
    results: {
      "decision-record-v2": [
        ...PLAN_AND_FIX(),
        { output: RECORD, files: { [SCHEDULER]: `${FIXED}// evaluated per call\n` }, issues: contest() },
        ...after,
      ],
      "code-review-v3": [{ output: pass([FINDING, SECOND]) }, { output: pass([], [["F1", "still_present"], ["F2", "still_present"]]) }, ...reviews.map((output) => ({ output }))],
      "finding-verification-v2": [{ output: { verdicts: [verdict("F1", "confirmed"), verdict("F2", "confirmed", { quotes: [{ path: SCHEDULER_TEST, line: 5, text: "func TestStatus(t *testing.T) {" }] })] } }],
      "design-ruling-v1": [{ output: arbiter }],
    },
    supervisor,
    proofs: { TestArbiterNegative: "fail" },
    ...extra,
    profile: { ...(BANYANDB as object), review: { ...(BANYANDB as { review: object }).review, maxReentries: 4 } },
  });

  it("hands over from an accepted Fix; review-stands with a proof test sends it back to Fix, which fixes it (arbitrate-fixer)", () => {
    const sim = simulate(
      scenario(
        ruling({ finding: "F2", ruling: "review-stands", design: [{ source: "issue", quote: "Backups over five minutes", says: "The status of elapsed time is the issue." }], code: SECOND_CITE, proofTests: [PROOF] }),
        [{ output: RECORD, files: { [SCHEDULER_TEST]: `${TEST_FILE}// negative case\n` }, issues: (file) => {
          const i2 = file.issues.find((i) => i.id === "I2")!;
          i2.history.push({ actor: "fixer", from: i2.status, to: "fixed", note: "Covered a negative elapsed time." });
          i2.status = "fixed";
        } }],
        [pass([], [["I1", "resolved"], ["I2", "resolved"]])],
        [enter, back, leaveTo("fix"), back],
      ),
    );
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(sim.path).toEqual(["fix", "review", "integrate"]);
    // The hand-over came from Fix, after Fix was accepted on its other work.
    const at = sim.decisions.findIndex((d) => d.action.type === "supervise");
    const fixValidations = sim.decisions.slice(0, at).filter((d) => d.action.type === "validate" && d.action.validate.stageId === "fix");
    expect(fixValidations.length).toBe(2);
    expect(sim.supervised[0]!.reason).toContain("Fix is accepted on its other work, and the fixer contests 1 finding(s)");
    expect(sim.supervised[0]!.reason).toContain("I2 pkg/timestamp/scheduler_test.go:5-8");
    expect(sim.supervised[0]!.reason).toContain("the fixer contests it: The issue scopes the change to long actions");
    expect(sim.supervised[0]!.reason.startsWith("Design conflict without a ruling (I2): enter arbitrate from Fix")).toBe(true);
    expect((sim.decisions[at]!.action as { supervise: SuperviseSpec }).supervise.offers).toEqual([expect.objectContaining({ stageId: "arbitrate", requiredBeforeStop: true })]);
    // The proof test ran in a checkout of the candidate with the test added, under the profile's runner.
    const proof = sim.jobs.find((j) => j.stageId === "arbitrate" && j.checkout !== undefined)!;
    expect(proof.checkout).toEqual({ from: "candidate", write: [{ path: PROOF.path, content: PROOF.content }] });
    expect((proof.input as { commands: Array<{ id: string; argv: string[] }> }).commands[0]).toMatchObject({ id: "proof-test", argv: PROFILE.runner.argv({ package: "./pkg/timestamp", name: "TestArbiterNegative" }) });
    // Leaving to Fix is a reentry; the fixer is told the ruling.
    const fixes = sim.jobs.filter((j) => j.purpose === "work");
    expect(assignmentOf(fixes.at(-1)!)).toContain("R1 on I2: review-stands");
    expect(sim.ledger.issues.issues.find((i) => i.id === "I2")!.history.map((h) => `${h.actor}:${h.to}`)).toEqual(["verifier:open", "fixer:design-conflict", "arbiter:open", "fixer:fixed", "reviewer:done"]);
    expect(sim.body).toContain("Proof test `TestArbiterNegative` (pkg/timestamp/arbiter_proof_test.go, expected to fail)");
    expect(sim.body).toContain("failed by assertion on the candidate, as claimed");
  });

  it("keeps the arbiter out of the implementer's sessions when the implementer starts fresh sessions (0.41.0)", () => {
    const base = scenario(
      ruling({ finding: "F2", ruling: "review-stands", design: [{ source: "issue", quote: "Backups over five minutes", says: "The status of elapsed time is the issue." }], code: SECOND_CITE, proofTests: [PROOF] }),
      [{ output: RECORD, files: { [SCHEDULER_TEST]: `${TEST_FILE}// negative case\n` }, issues: (file) => {
        const i2 = file.issues.find((i) => i.id === "I2")!;
        i2.history.push({ actor: "fixer", from: i2.status, to: "fixed", note: "Covered a negative elapsed time." });
        i2.status = "fixed";
      } }],
      [pass([], [["I1", "resolved"], ["I2", "resolved"]])],
      [enter, back, leaveTo("fix"), back],
    );
    const profile = { ...(base.profile as object), implementer: { freshSession: { afterContinuations: 1 } } };
    const sim = simulate({ ...base, profile });
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const opOf = new Map<JobSpec, string>(sim.decisions.flatMap((d, i) => (d.action.type === "dispatch" ? [[d.action.job, `op-${i}`] as [JobSpec, string]] : [])));
    const implementerOps = new Set(sim.jobs.filter((j) => j.jobId === "implementer").map((j) => opOf.get(j)));
    const arbiterOps = new Set(arbiterJobs(sim.jobs).map((j) => opOf.get(j)));
    // The policy started at least one implementer session fresh, with its hand-off.
    const fresh = sim.jobs.filter((j) => j.jobId === "implementer").slice(1).filter((j) => j.continueFrom === undefined);
    expect(fresh.length).toBeGreaterThan(0);
    for (const j of fresh) expect(assignmentOf(j)).toContain("You start a fresh session");
    // The arbiter starts fresh and continues only its own session; the implementer continues only its own.
    expect(arbiterJobs(sim.jobs)[0]!.continueFrom).toBeUndefined();
    for (const j of arbiterJobs(sim.jobs)) if (j.continueFrom !== undefined) expect(arbiterOps.has(j.continueFrom)).toBe(true);
    for (const j of sim.jobs.filter((x) => x.jobId === "implementer")) if (j.continueFrom !== undefined) expect(implementerOps.has(j.continueFrom)).toBe(true);
    // And a ruling the arbiter gave in the implementer's session is still refused (the qualification case).
    const shared = QUALIFICATION_CASES.find((c) => c.name === "an arbiter that ran in the implementer's session")!;
    expect(shared.expected).toBe("failed");
    expect(qualifyValidators(validatorById).candidateMismatches.filter((m) => m.includes("implementer's session"))).toEqual([]);
  });

  it("implementation-stands leaves to Review as a forward move, with no correction spent (arbitrate-fixer-stands)", () => {
    let before = -1;
    const sim = simulate(
      scenario(
        ruling({ finding: "F2", design: [{ source: "issue", quote: "Backups over five minutes", says: "The change is about long actions." }], code: SECOND_CITE }),
        [],
        [pass([], [["I1", "resolved"]])],
        [enter, back, ({ view }) => ((before = view.budgets.corrections), { type: "reenter", reenter: { stageId: "review", reason: "implementation stands" } }), back],
      ),
    );
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(sim.path).toEqual(["fix", "review", "integrate"]);
    expect(sim.budgets.corrections).toBe(before);
    expect(sim.ledger.issues.issues.find((i) => i.id === "I2")).toMatchObject({ status: "dismissed", ruling: "R1" });
    expect(sim.ledger.findings.find((f) => f.id === "F2")).toMatchObject({ state: "dismissed", ruling: "R1" });
  });

  it("corrects a failing Fix check before handing the conflict over", () => {
    const sim = simulate({
      ...scenario(ruling({ finding: "F2", design: [{ source: "issue", quote: "Backups over five minutes", says: "x" }], code: SECOND_CITE }), [{ output: RECORD, files: { [SCHEDULER]: `${FIXED}// evaluated per call, twice\n` } }], [pass([], [["I1", "resolved"]])], [enter, back, leaveTo("review"), back]),
      greenFails: [2],
    });
    const at = sim.decisions.findIndex((d) => d.action.type === "supervise");
    const works = sim.decisions.slice(0, at).filter((d) => d.action.type === "dispatch" && d.action.job.purpose === "work");
    // The plan's implementation, the review correction, and the correction of the failed GREEN, all before the hand-over.
    expect(works).toHaveLength(3);
    expect(assignmentOf((works[2]!.action as { job: JobSpec }).job)).toContain("Your last change did not pass");
  });
});

describe("rulings in the findings ledger", () => {
  const D1 = "d1";
  const D2 = "d2";
  let n = 0;
  const rec = (kind: EvidenceRecord["kind"], payload: Record<string, unknown>, digest?: string, producer?: Record<string, unknown>): EvidenceRecord => ({
    ref: `r${++n}`,
    kind,
    ...(digest !== undefined ? { candidateDigest: digest } : {}),
    payload: { ...payload, ...(producer !== undefined ? { producer } : {}) },
  });
  const agent = (stageId: string, purpose: string, output: unknown, digest: string) =>
    rec("other", { codingAgent: { harness: "codex", status: "completed", output } }, digest, { operationId: `op${n}`, stageId, attempt: 1, purpose, readOnly: true, kind: "agent", executorId: "graphloom.coding-agent/run" });
  const file = (bytes: string, digest: string) => rec("file", { path: SCHEDULER, bytes }, digest);
  const point = (finding: string, digest: string) => rec("command", { command: { id: "design-point", argv: ["sh", "-c", "x", "design-point", finding], exitCode: 0, stdoutTail: "", stderrTail: "" } }, digest, { operationId: "p", stageId: "arbitrate", attempt: 1, purpose: "diagnostic", readOnly: true, kind: "command" });
  const receiptFor = (refs: EvidenceRecord[], version = "1"): Receipt => ({ id: `rc${n}`, stageId: "arbitrate", requirementId: "design-ruling", validatorBinding: { requirementId: "design-ruling", validatorId: "design-ruling", version }, candidateFingerprint: "f", evidenceRefs: refs.map((e) => e.ref), valid: true });

  const base = () => {
    const evidence = [
      agent("review", "review", pass([FINDING]), D1),
      agent("review", "diagnostic", { verdicts: [DESIGN_LEVEL()] }, D1),
      file(FIXED, D1),
      point("F1", D1),
      agent("arbitrate", "review", ruling(), D1),
    ];
    return { evidence, receipts: [receiptFor(evidence)] };
  };

  it("counts a ruling only on a design-ruling receipt minted under the binding admitted now", () => {
    const { evidence, receipts } = base();
    expect(findingLedger(evidence, { receipts }).rulings.map((r) => r.id)).toEqual(["R1"]);
    expect(findingLedger(evidence).rulings).toEqual([]);
    expect(findingLedger(evidence, { receipts, bindings: [{ requirementId: "design-ruling", validatorId: "design-ruling", version: "2" }] }).rulings).toEqual([]);
    expect(designConflicts(findingLedger(evidence))).toHaveLength(1);
    expect(designConflicts(findingLedger(evidence, { receipts }))).toHaveLength(0);
  });

  it("keeps a finding dismissed when a later pass raises it by name while the cited lines match, and verifies it again once they change", () => {
    const { evidence, receipts } = base();
    const unchanged = [...evidence, agent("review", "review", pass([{ ...FINDING, finding: "I1" }]), D2), file(FIXED, D2)];
    expect(findingLedger(unchanged, { receipts }).findings[0]).toMatchObject({ state: "dismissed", ruling: "R1" });
    const changed = [...evidence, agent("review", "review", pass([{ ...FINDING, finding: "I1" }]), D2), file(FIXED.replace("if running {", "if busy {"), D2)];
    const lapsed = findingLedger(changed, { receipts }).findings[0]!;
    expect(lapsed.state).toBe("pending");
    expect(lapsed.ruling).toBeUndefined();
  });

  it("dismisses a new comment on the ruled point when the verifier refutes it citing the ruling, on the ruling's own citations", () => {
    const { evidence, receipts } = base();
    const again = [
      ...evidence,
      agent("review", "review", pass([{ ...FINDING, start_line: 30, end_line: 31, content: "Running at the limit is indistinguishable." }]), D2),
      file(FIXED, D2),
      agent("review", "diagnostic", { verdicts: [verdict("F2", "refuted", { ruling: "R1" })] }, D2),
    ];
    const ledger = findingLedger(again, { receipts });
    expect(ledger.findings[1]).toMatchObject({ id: "F2", state: "dismissed", ruling: "R1" });
    expect(ledger.findings[1]!.refutation!.reason).toContain("(design ruling R1)");
  });

  it("applies a ruling to the finding a later pass names when the view lacks the pass that raised it (a validator's view)", () => {
    const { evidence, receipts } = base();
    // The controller shows a validator only the candidate's latest review pass: the one that raised F1 is gone.
    const partial = [...evidence.slice(1), agent("review", "review", pass([{ ...FINDING, finding: "I1" }]), D1)];
    const ledger = findingLedger(partial, { receipts });
    expect(ledger.findings.map((f) => [f.id, f.state, f.ruling])).toEqual([["F1", "dismissed", "R1"]]);
    expect(ledger.issues.issues.find((i) => i.id === "I1")).toMatchObject({ status: "dismissed", ruling: "R1" });
    // A new comment after it is numbered past it.
    const more = findingLedger([...partial, agent("review", "review", pass([SECOND]), D1)], { receipts });
    expect(more.findings.map((f) => f.id)).toEqual(["F1", "F2"]);
    // An unrelated finding in the view's only pass does not take the id a waiting ruling reserves.
    const unrelated = findingLedger([...evidence.slice(1), agent("review", "review", pass([SECOND]), D1)], { receipts });
    expect(unrelated.findings.map((f) => f.id)).toEqual(["F2"]);
  });

  it("keeps a declined point deferred in a validator's view that lacks the pass that raised it", () => {
    const decline = rec("other", { type: "operator-approval", approvalId: "design-ruling", decision: "decline", files: [], operator: "op", at: "t", generation: 2 });
    const evidence = [agent("review", "review", pass([FINDING]), D1), agent("review", "diagnostic", { verdicts: [DESIGN_LEVEL()] }, D1), point("F1", D1), decline];
    const receipts = [receiptFor(evidence)];
    expect(findingLedger(evidence, { receipts }).findings[0]).toMatchObject({ id: "F1", state: "deferred" });
    const partial = [...evidence.slice(1), agent("review", "review", pass([{ ...FINDING, finding: "I1" }]), D1)];
    const ledger = findingLedger(partial, { receipts });
    expect(ledger.findings.map((f) => [f.id, f.state])).toEqual([["F1", "deferred"]]);
    expect(ledger.deferred.map((d) => d.finding)).toEqual(["F1"]);
  });

  it("lapses a review-stands ruling once a pass sees the lines it cites changed", () => {
    const evidence = [
      agent("review", "review", pass([FINDING]), D1),
      agent("review", "diagnostic", { verdicts: [DESIGN_LEVEL()] }, D1),
      file(FIXED, D1),
      point("F1", D1),
      agent("arbitrate", "review", ruling({ ruling: "review-stands" }), D1),
    ];
    const receipts = [receiptFor(evidence)];
    expect(findingLedger(evidence, { receipts }).findings[0]).toMatchObject({ state: "confirmed", ruling: "R1" });
    const same = [...evidence, file(FIXED, D2), agent("review", "review", pass([], [["I1", "still_present"]]), D2)];
    expect(findingLedger(same, { receipts }).findings[0]!.ruling).toBe("R1");
    const changed = [...evidence, file(FIXED.replace("if running {", "if busy {"), D2), agent("review", "review", pass([], [["I1", "still_present"]]), D2)];
    const lapsed = findingLedger(changed, { receipts }).findings[0]!;
    expect(lapsed).toMatchObject({ state: "confirmed" });
    expect(lapsed.ruling).toBeUndefined();
  });

  it("orders a validator's history and evidence by the run's record sequence, so an older approval is not taken for the newest decision", () => {
    const seqRef = (e: EvidenceRecord, seq: number): EvidenceRecord => ({ ...e, ref: `ev-g1-${seq}-abcd` });
    const old = seqRef({ ...rec("other", { type: "operator-approval", approvalId: "design-ruling", decision: "approve", files: [], inputs: { finding: "F1", ruling: "review-stands", note: "n" }, operator: "op", at: "t", generation: 1 }) }, 5);
    const later = seqRef(agent("arbitrate", "review", ruling({ finding: "F2" }), D2), 9);
    // History (another candidate) first, then the live candidate's records and every record without one, as the controller passes them.
    const given = [later, old];
    expect(chronological(given).map((e) => e.ref)).toEqual([old.ref, later.ref]);
    const receipt: Receipt = { ...receiptFor([old, later]), id: "rc-later" };
    expect([...acceptedRulingSources(chronological(given), { receipts: [receipt] })]).toEqual([[later.ref, "rc-later"]]);
  });

  it("reads finding-verification-v2's design fields, and a v1 verdict as not design-level", () => {
    const parsed = parseVerification({ verdicts: [DESIGN_LEVEL(), { finding: "F2", verdict: "refuted", reason: "r", quotes: [] }] });
    expect("verdicts" in parsed && parsed.verdicts.get("F1")).toMatchObject({ designLevel: true, designBasis: expect.stringContaining("design call") });
    expect("verdicts" in parsed && parsed.verdicts.get("F2")!.designLevel).toBeUndefined();
  });
});

describe("design-ruling-v1 checks", () => {
  const evidence: EvidenceRecord[] = [
    { ref: "i", kind: "other", payload: { github: { item: { number: ISSUE, title: "T", state: "open", url: "u", labels: [], body: "Backups over five minutes log action timed out." } }, producer: { operationId: "o", stageId: "fix", purpose: "diagnostic", readOnly: true, kind: "command", executorId: "graphloom.github/get-issue" } } },
    { ref: "c", kind: "other", payload: { github: { items: [{ author: "m", createdAt: null, body: COMMENT }], page: { complete: true } }, producer: { operationId: "o2", stageId: "fix", purpose: "diagnostic", readOnly: true, kind: "command", executorId: "graphloom.github/list-issue-comments" } } },
    { ref: "f", kind: "file", candidateDigest: "d", payload: { path: SCHEDULER, bytes: FIXED } },
  ];
  const files = new Map([[`d\n${SCHEDULER}`, FIXED]]);
  const pinned = pinnedTexts(evidence, PROFILE, { number: ISSUE, title: "T", state: "open", url: "u", body: "Backups over five minutes log action timed out.", labels: [] });
  const check = (r: ArbiterResult, changed: string[] = []) => checkRuling(r, { point: "F1", pinned, files, digest: "d", changed, profile: PROFILE });

  it("verifies design quotes against the pinned texts and code citations against the candidate", () => {
    expect(pinned.map((p) => p.source)).toEqual(["issue", "comment:1"]);
    expect(check(ruling())).toEqual({ problems: [], observe: [] });
    expect(check(ruling({ design: [{ source: "comment:1", quote: "short", says: "x" }] })).problems[0]).toContain("design statement 1's quote is not in comment:1");
    expect(check(ruling({ design: [{ source: "doc:design.md", quote: "A running backup is not an error", says: "x" }] })).problems[0]).toContain("which the run did not pin");
    expect(check(ruling({ code: [{ path: SCHEDULER, line: 40, quote: "if running {" }] })).problems[0]).toContain("code citation 1's quote is not within three lines");
    expect(check(ruling({ code: [{ path: "pkg/other.go", line: 1, quote: "package other" }] })).observe).toEqual(["pkg/other.go"]);
    expect(check(ruling({ design: [] })).problems[0]).toContain("at least one design statement");
    expect(check(ruling({ finding: "F2" })).problems[0]).toContain("the point to settle is F1");
    expect(check(ruling({ ruling: "undecidable" })).problems[0]).toContain("undecidable ruling states the question");
  });

  it("holds proof tests to new test paths outside the change", () => {
    const t = { path: "pkg/timestamp/proof_test.go", name: "TestProof", content: "package timestamp\n", expect: "fail" as const, shows: "x" };
    expect(check(ruling({ proofTests: [t] })).problems).toEqual([]);
    expect(check(ruling({ proofTests: [{ ...t, path: "pkg/timestamp/proof.go" }] })).problems[0]).toContain("not a test path");
    expect(check(ruling({ proofTests: [t] }), [t.path]).problems[0]).toContain("the candidate changes that path");
    expect(check(ruling({ proofTests: [{ ...t, path: "../proof_test.go" }] })).problems[0]).toContain(". or .. segment");
    expect(check(ruling({ proofTests: [t, { ...t, path: "a_test.go" }, { ...t, path: "b_test.go" }] })).problems).toContain("more than 2 proof tests");
  });
});

describe("the issues file with design conflicts", () => {
  const table = (): IssueTable => {
    const t = emptyIssueTable();
    createIssue(t, { id: "F1", comment: FINDING }, { status: "open", actor: "verifier", note: "confirmed", raisedIn: 1, ctx: { round: 1, digest: "d1", ref: "e1" } });
    t.written = new Map(t.issues.map((i) => [i.id, structuredClone(i)]));
    return t;
  };
  const read = (t: IssueTable, edit: (f: IssueFile) => void, ruled?: string) => {
    const file = JSON.parse(issueFileJson(t)) as IssueFile;
    edit(file);
    applyFixerRead(t, { present: true, text: JSON.stringify(file) }, { round: 2, digest: "d2", ref: "e2" }, () => ruled);
    return t;
  };
  const contest = (note: string) => (f: IssueFile) => {
    f.issues[0]!.status = "design-conflict";
    f.issues[0]!.history.push({ actor: "fixer", from: "open", to: "design-conflict", note });
  };

  it("accepts the fixer contesting an open issue with its argument", () => {
    const t = read(table(), contest('It contradicts "A running backup is not an error".'));
    expect(t.issues[0]).toMatchObject({ status: "design-conflict" });
    expect(t.rejections).toEqual([]);
  });

  it("rejects a contest while a ruling holds, one without an argument, and one over 2,000 characters", () => {
    expect(read(table(), contest("x"), "R1").rejections[0]!.note).toContain("ruling R1 holds for it");
    expect(read(table(), (f) => void (f.issues[0]!.status = "design-conflict")).rejections[0]!.note).toContain("without a history entry");
    expect(read(table(), contest("y".repeat(2_001))).rejections[0]!.note).toContain("more than 2000");
    expect(read(table(), (f) => void (f.issues[0]!.status = "deferred")).rejections[0]!.note).toContain("only the operator defers");
  });
});

describe("the pull request's design sections", () => {
  it("renders Design rulings and Open design questions after the review issues", () => {
    const body = pullRequestDescription(PROFILE, {
      issue: ISSUE,
      issueTitle: "T",
      record: RECORD,
      base: "base",
      review: "Reviewed.",
      issues: ["| Issue |"],
      rulings: ["- **R1** on I1: `implementation-stands`"],
      openDesignQuestions: ["- I2: Should it?"],
    });
    const at = (s: string) => body.indexOf(s);
    expect(at("## Review issues")).toBeLessThan(at("## Design rulings"));
    expect(at("## Design rulings")).toBeLessThan(at("## Open design questions"));
  });
});

describe("the rehearsal scenarios", () => {
  it("declare the Arbitrate scenarios with their expected paths", () => {
    const { scenarios } = rehearsal(BANYANDB);
    for (const name of ["arbitrate-review", "arbitrate-fixer", "arbitrate-fixer-stands"]) {
      expect(scenarios[name]!.expect, name).toMatchObject({ status: "succeeded", path: ["triage", "fix", "review", "integrate"] });
    }
    expect(scenarios["arbitrate-operator"]!.expect).toMatchObject({ status: "stopped", stopReason: "design ruling needs the operator" });
    // Every verification reply carries finding-verification-v2's design fields.
    for (const [name, s] of Object.entries(scenarios)) {
      for (const reply of s.results["finding-verification-v2"] ?? []) {
        for (const v of (reply.output as { verdicts: object[] }).verdicts) expect(v, name).toHaveProperty("designLevel");
      }
      expect(s.results["finding-verification-v1"], name).toBeUndefined();
    }
  });

  it("walks the fixer's contest through the real issues-file diff", () => {
    const s = rehearsal(BANYANDB).scenarios["arbitrate-fixer-stands"]!;
    const effect = s.results["decision-record-v2"]![2]!.effects!.find((e) => e.path === ".graphloom/issues.json")!;
    const t = emptyIssueTable();
    const raised = (s.results["code-review-v3"]![0]!.output as { comments: Array<Record<string, unknown>> }).comments;
    raised.forEach((c, i) => createIssue(t, { id: `F${i + 1}`, comment: c as never }, { status: "open", actor: "verifier", note: "confirmed", raisedIn: 1, ctx: { round: 1, digest: "d1", ref: "e1" } }));
    t.written = new Map(t.issues.map((i) => [i.id, structuredClone(i)]));
    applyFixerRead(t, { present: true, text: effect.bytes }, { round: 2, digest: "d2", ref: "e2" });
    expect(t.rejections).toEqual([]);
    expect(t.issues.map((i) => i.status)).toEqual(["fixed", "design-conflict"]);
  });
});


describe("behavioral findings are fixed test-first (0.18.0)", () => {
  const REGRESSION = {
    path: "pkg/timestamp/status_running_test.go",
    name: "TestStatusRunningAtLimit",
    content: 'package timestamp\n\nimport "testing"\n\nfunc TestStatusRunningAtLimit(t *testing.T) {\n\tif Status(generatedLimit, true) != "running" {\n\t\tt.Fatal("a running action at the limit is not reported as running")\n\t}\n}\n',
  };
  const PROOF = { path: "pkg/timestamp/arbiter_running_test.go", name: "TestArbiterRunning", content: "package timestamp\n\n// the arbiter's proof\n", expect: "fail" as const, shows: "Status at the limit while running is wrong." };
  const BEHAVIORAL = (finding = "F1") => verdict(finding, "confirmed", { behavioral: true });
  const reproduced = (t = REGRESSION) => ({ reproductions: [{ finding: "I1", outcome: "reproduced", test: t, attempt: "Status at the limit while running.", observed: "--- FAIL: TestStatusRunningAtLimit" }] });
  const CANNOT = { reproductions: [{ finding: "I1", outcome: "cannot-reproduce", test: { path: "pkg/timestamp/try_test.go", name: "TestTry", content: "package timestamp\n" }, attempt: "Called Status at the limit with running true and false.", observed: "Both cases pass: the code already reports running." }] };
  const FIX_AGAIN = `${FIXED}// tells running apart at the limit\n`;
  /** Round 1 confirms F1, behavioral; the graph sends Fix back. */
  const scenario = (extra: { reproductions: Reply[]; fixes: Reply[]; reviews?: object[]; arbiter?: ArbiterResult } & Partial<Scenario>): Scenario => {
    const { reproductions, fixes, reviews, arbiter, ...rest } = extra;
    return {
      results: {
        "decision-record-v2": [...PLAN_AND_FIX(), ...fixes],
        "code-review-v3": [{ output: pass([FINDING]) }, { output: pass([], [["F1", "still_present"]]) }, ...(reviews ?? [pass([], [["I1", "resolved"]])]).map((output) => ({ output }))],
        "finding-verification-v2": [{ output: { verdicts: [BEHAVIORAL()] } }],
        "finding-reproduction-v1": reproductions,
        "design-ruling-v1": [{ output: arbiter ?? ruling() }],
      },
      ...rest,
    };
  };
  const findingTestJobs = (jobs: JobSpec[]) => jobs.filter((j) => (j.input as { commands?: Array<{ id: string }> }).commands?.[0]?.id === "finding-test");

  it("reads behavioral from the verifier, never together with designLevel; a verdict without it is not behavioral", () => {
    const parsed = parseVerification({ verdicts: [BEHAVIORAL(), { ...DESIGN_LEVEL("F2"), behavioral: true }, verdict("F3", "confirmed")] });
    expect("verdicts" in parsed && parsed.verdicts.get("F1")!.behavioral).toBe(true);
    expect("verdicts" in parsed && parsed.verdicts.get("F2")!.behavioral).toBeUndefined();
    expect("verdicts" in parsed && parsed.verdicts.get("F3")!.behavioral).toBeUndefined();
    const schema = JSON.parse(VERIFICATION_SCHEMA) as { properties: { verdicts: { items: { required: string[] } } } };
    expect(schema.properties.verdicts.items.required).toContain("behavioral");
    const text = verificationInstruction(PROFILE, { findings: [], background: "b", changed: [] });
    expect(text).toContain("Set `behavioral` to true when the finding is about runtime behaviour a test can show: wrong output, a crash, a race, a leak, or wrong error handling");
    expect(text).toContain("a missing test");
    // A finding confirmed by a verdict without the field (before 0.18.0, or a run that kept its pinned schema) keeps today's handling.
    const agent = (purpose: string, output: unknown, ref: string): EvidenceRecord => ({
      ref,
      kind: "other",
      candidateDigest: "d1",
      payload: { codingAgent: { harness: "x", status: "completed", output }, producer: { operationId: ref, stageId: "review", purpose, readOnly: true, kind: "agent", executorId: "graphloom.coding-agent/run" } },
    });
    const old = findingLedger([agent("review", pass([FINDING]), "a"), agent("diagnostic", { verdicts: [verdict("F1", "confirmed")] }, "b")]);
    expect(old.findings[0]).toMatchObject({ state: "confirmed" });
    expect(needsReproduction(old.findings[0]!)).toBe(false);
    const now = findingLedger([agent("review", pass([FINDING]), "a"), agent("diagnostic", { verdicts: [BEHAVIORAL()] }, "b")]);
    expect(needsReproduction(now.findings[0]!)).toBe(true);
  });

  it("parses the reproduction result", () => {
    expect(parseReproduction(reproduced())).toEqual({ entries: [{ finding: "F1", outcome: "reproduced", test: REGRESSION, attempt: "Status at the limit while running.", observed: "--- FAIL: TestStatusRunningAtLimit" }] });
    expect(parseReproduction({})).toEqual({ problem: "the reproduction returned no reproductions" });
  });

  it("asks for a failing test first, runs it on the reviewed change with only it added, and holds the fix to the same bytes, passing", () => {
    const sim = simulate(
      scenario({
        reproductions: [{ output: reproduced() }],
        fixes: [{ output: RECORD, files: { [REGRESSION.path]: REGRESSION.content, [SCHEDULER]: FIX_AGAIN } }],
      }),
    );
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(sim.supervised).toEqual([]);
    // The reproduction: a read-only job continuing the implementer's session, before any code changes.
    const repro = sim.jobs.find((j) => j.resultSchema === "finding-reproduction-v1")!;
    expect(repro).toMatchObject({ jobId: "implementer", stageId: "fix", purpose: "verify", readOnly: true, input: { harness: "claude-code" } });
    expect(repro.continueFrom).toBeDefined();
    expect(assignmentOf(repro)).toContain("write for each finding a test that fails on the change as it is now");
    expect(assignmentOf(repro)).toContain("I1 pkg/timestamp/scheduler.go:4-9");
    // The failing half: the reviewed change with exactly the test added, before the implementer's next run.
    const [red, green] = findingTestJobs(sim.jobs);
    expect(red!.checkout).toEqual({ from: "candidate", write: [{ path: REGRESSION.path, content: REGRESSION.content }] });
    expect((red!.input as { commands: Array<{ argv: string[] }> }).commands[0]!.argv).toEqual(PROFILE.runner.argv({ package: "./pkg/timestamp", name: REGRESSION.name }));
    const works = sim.jobs.filter((j) => j.purpose === "work");
    expect(sim.jobs.indexOf(repro)).toBeLessThan(sim.jobs.indexOf(red!));
    expect(sim.jobs.indexOf(red!)).toBeLessThan(sim.jobs.indexOf(works[1]!));
    expect(assignmentOf(works[1]!)).toContain("Test-first: its regression test is your test `TestStatusRunningAtLimit` in `pkg/timestamp/status_running_test.go`, which failed by assertion on the reviewed change. Add that file to your change byte for byte");
    expect(assignmentOf(works[1]!)).toContain('t.Fatal("a running action at the limit is not reported as running")');
    // The passing half: the change as it is, the test part of it.
    expect(green!.checkout).toEqual({ from: "candidate" });
    expect(sim.jobs.indexOf(green!)).toBeGreaterThan(sim.jobs.indexOf(works[1]!));
    expect(sim.ledger.findings[0]).toMatchObject({ state: "fixed", behavioral: true, reproduction: { by: "implementer", test: REGRESSION } });
    expect(sim.ledger.issues.issues[0]!.regressionTest).toContain("TestStatusRunningAtLimit (pkg/timestamp/status_running_test.go): fails on the reviewed change");
    expect(sim.body).toContain("## Regression tests");
    expect(sim.body).toContain("- I1 (`pkg/timestamp/scheduler.go:4`): `TestStatusRunningAtLimit` in `pkg/timestamp/status_running_test.go` failed by assertion on the reviewed change");
    // The code review validator holds the delivered change to the test: without its passing run there, the finding is not fixed.
    const digest = sim.evidence.at(-1)!.candidateDigest!;
    const isGreen = (e: EvidenceRecord) => {
      const p = e.payload as { command?: { id?: string }; checkout?: { written?: unknown } };
      return p.command?.id === "finding-test" && p.checkout?.written === undefined;
    };
    const evaluate = (evidence: EvidenceRecord[]) =>
      validatorById("open-code-review")!.evaluate({
        requirementId: "code-review",
        statement: "s",
        evidence: evidence.filter((e) => e.candidateDigest === undefined || e.candidateDigest === digest),
        history: evidence.filter((e) => e.candidateDigest !== undefined && e.candidateDigest !== digest),
        candidateDigest: digest,
        config: BANYANDB,
        receipts: sim.receipts,
        validatorBindings: createGraph().describe(BANYANDB).defaultValidators,
      });
    expect(evaluate(sim.evidence)).toMatchObject({ status: "passed" });
    expect(evaluate(sim.evidence.filter((e) => !isGreen(e)))).toMatchObject({ status: "failed" });
  });

  it("hands a fresh reproduction session the run's state when the implementer's session is past its bounds (0.41.0)", () => {
    const base = scenario({
      reproductions: [{ output: reproduced() }],
      fixes: [{ output: RECORD, files: { [REGRESSION.path]: REGRESSION.content, [SCHEDULER]: FIX_AGAIN } }],
    });
    const sim = simulate({ ...base, profile: { ...(BANYANDB as object), implementer: { freshSession: { afterContinuations: 1 } } } });
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const opOf = new Map(sim.decisions.flatMap((d, i) => (d.action.type === "dispatch" ? [[d.action.job, { op: `op-${i}`, reason: d.reason }] as const] : [])));
    // Plan, then the first pass continuing it (one continuation): the reproduction starts fresh, with the hand-off and the record.
    const repro = sim.jobs.find((j) => j.resultSchema === "finding-reproduction-v1")!;
    expect(repro.continueFrom).toBeUndefined();
    expect(assignmentOf(repro)).toContain("You start a fresh session: GraphLoom ended the implementer's session (the continued session ran over 1 continuation(s)");
    expect(assignmentOf(repro)).toContain("The decision record the change follows:");
    expect(assignmentOf(repro)).toContain("The operator's request for this run");
    expect(assignmentOf(repro)).toContain("write for each finding a test that fails on the change as it is now");
    expect(opOf.get(repro)!.reason).toContain("(read-only); fresh implementer session: the continued session ran over 1 continuation(s)");
    // The fix pass that follows continues the reproduction's session.
    const works = sim.jobs.filter((j) => j.purpose === "work");
    expect(works[1]!.continueFrom).toBe(opOf.get(repro)!.op);
  });

  it("sends the change back when the fix does not carry the regression test byte for byte", () => {
    const sim = simulate(
      scenario({
        reproductions: [{ output: reproduced() }],
        fixes: [
          { output: RECORD, files: { [SCHEDULER]: FIX_AGAIN } },
          { output: RECORD, files: { [REGRESSION.path]: REGRESSION.content } },
        ],
      }),
    );
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const works = sim.jobs.filter((j) => j.purpose === "work");
    expect(works).toHaveLength(3);
    expect(assignmentOf(works[2]!)).toContain(
      "I1's regression test `TestStatusRunningAtLimit` in `pkg/timestamp/status_running_test.go`: the regression test file pkg/timestamp/status_running_test.go must be part of the change with exactly the bytes that failed on the reviewed change; it is missing",
    );
  });

  it("does not count a test that passes on the reviewed change; the arbiter's review-stands proof test becomes the regression test", () => {
    const sim = simulate(
      scenario({
        reproductions: [{ output: reproduced() }],
        fixes: [
          // Nothing reproduced, so nothing to change.
          { output: RECORD },
          { output: RECORD, files: { [PROOF.path]: PROOF.content, [SCHEDULER]: FIX_AGAIN } },
        ],
        arbiter: ruling({ ruling: "review-stands", proofTests: [PROOF] }),
        findingTests: { [REGRESSION.name]: { red: "pass" } },
        proofs: { [PROOF.name]: "fail" },
        supervisor: [enter, back, leaveTo("fix"), back],
      }),
    );
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(sim.supervised[0]!.reason).toContain("the implementer could not reproduce 1 behavioral finding(s) with a test that fails on the reviewed change");
    expect(sim.supervised[0]!.reason).toContain("enter arbitrate from Fix");
    const works = sim.jobs.filter((j) => j.purpose === "work");
    expect(assignmentOf(works[1]!)).toContain("You could not reproduce it with a test that fails on the reviewed change");
    expect(assignmentOf(works[1]!)).toContain("Change no code for it in this round");
    const arbiter = arbiterJobs(sim.jobs)[0]!;
    expect(assignmentOf(arbiter)).toContain("which the verifier confirmed as a behavioral defect but the implementer could not reproduce");
    expect(assignmentOf(arbiter)).toContain("but its run reports passed");
    expect(assignmentOf(arbiter)).toContain("The test it wrote: `TestStatusRunningAtLimit` in `pkg/timestamp/status_running_test.go`");
    expect(assignmentOf(works[2]!)).toContain("Test-first: its regression test is the proof test of design ruling R1 `TestArbiterRunning` in `pkg/timestamp/arbiter_running_test.go`");
    expect(assignmentOf(works[2]!)).toContain("// the arbiter's proof");
    expect(sim.ledger.findings[0]).toMatchObject({ state: "fixed", ruling: "R1", reproduction: { by: "R1", test: { path: PROOF.path, name: PROOF.name, content: PROOF.content } } });
    // No second reproduction: the ruling's finding is not reproduced again.
    expect(sim.jobs.filter((j) => j.resultSchema === "finding-reproduction-v1")).toHaveLength(1);
    expect(sim.body).toContain("`TestArbiterRunning` in `pkg/timestamp/arbiter_running_test.go`, the proof test of design ruling R1, failed by assertion on the reviewed change");
  });

  it("hands a finding the implementer cannot reproduce to the arbiter, which may dismiss it (implementation-stands)", () => {
    const sim = simulate(
      scenario({
        reproductions: [{ output: CANNOT }],
        fixes: [{ output: RECORD }],
        reviews: [pass()],
        supervisor: [enter, back, leaveTo("review"), back],
      }),
    );
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(findingTestJobs(sim.jobs)).toEqual([]);
    expect(sim.supervised[0]!.reason).toContain("the implementer could not reproduce it with a failing test: Called Status at the limit with running true and false.");
    const arbiter = arbiterJobs(sim.jobs)[0]!;
    expect(assignmentOf(arbiter)).toContain("- What it tried: Called Status at the limit with running true and false.");
    expect(assignmentOf(arbiter)).toContain("- What it observed: Both cases pass: the code already reports running.");
    expect(sim.ledger.findings[0]).toMatchObject({ state: "dismissed", ruling: "R1" });
    expect(sim.body).toContain("design ruling R1 (implementation-stands) settled it.");
    expect(sim.body).toContain("not reproduced with a failing test (Called Status at the limit with running true and false.");
  });

  it("keeps today's handling for a finding the verifier did not judge behavioral", () => {
    for (const v of [verdict("F1", "confirmed"), verdict("F1", "confirmed", { behavioral: false })]) {
      const s = scenario({ reproductions: [], fixes: [{ output: RECORD, files: { [SCHEDULER]: FIX_AGAIN } }] });
      s.results["finding-verification-v2"] = [{ output: { verdicts: [v] } }];
      const sim = simulate(s);
      expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      expect(sim.jobs.filter((j) => j.purpose === "verify")).toEqual([]);
      expect(findingTestJobs(sim.jobs)).toEqual([]);
      expect(sim.ledger.findings[0]).toMatchObject({ state: "fixed" });
      expect(sim.body).not.toContain("## Regression tests");
    }
  });

  it("goes to the supervisor when the implementer answers no finding after two reproduction jobs", () => {
    expect(() => simulate(scenario({ reproductions: [{ output: { reproductions: [] } }], fixes: [] }))).toThrow(
      /no usable test-first reproduction for I1 after 2 reproduction job\(s\) on the reviewed change: no entry for I1/,
    );
  });
});

describe("pinned regression tests run in batches (0.49.0)", () => {
  type Test = { path: string; name: string; content: string };
  const tests = (n: number): Test[] =>
    Array.from({ length: n }, (_, i) => {
      const name = `TestPinned${String(i + 1).padStart(2, "0")}Case`;
      return { path: `pkg/timestamp/pinned_${i + 1}_test.go`, name, content: `package timestamp\n\nimport "testing"\n\nfunc ${name}(t *testing.T) { t.Fatal("wrong") }\n` };
    });
  const FIX_AGAIN = `${FIXED}// fixed again\n`;
  const filesOf = (list: Test[]) => Object.fromEntries(list.map((t) => [t.path, t.content]));
  /** One behavioral finding per test, all found in round 1, each reproduced by its test; the fix carries every test. */
  const scenario = (list: Test[], extra: Partial<Scenario> = {}, fixes?: Reply[]): Scenario => {
    const ids = list.map((_, i) => i + 1);
    const found = ids.map((i) => ({ ...FINDING, content: `Problem number ${i} of Status.`, evidence: `Case ${i} is wrong.`, distinct: true }));
    return {
      results: {
        "decision-record-v2": [...PLAN_AND_FIX(), ...(fixes ?? [{ output: RECORD, files: { ...filesOf(list), [SCHEDULER]: FIX_AGAIN } }])],
        "code-review-v3": [{ output: pass(found) }, { output: pass([], ids.map((i) => [`F${i}`, "still_present"])) }, { output: pass([], ids.map((i) => [`I${i}`, "resolved"])) }],
        "finding-verification-v2": [{ output: { verdicts: ids.map((i) => verdict(`F${i}`, "confirmed", { behavioral: true })) } }],
        "finding-reproduction-v1": [{ output: { reproductions: list.map((t, i) => ({ finding: `I${i + 1}`, outcome: "reproduced", test: t, attempt: "shown", observed: "--- FAIL" })) } }],
      },
      ...extra,
    };
  };
  const commandsOf = (j: JobSpec) => (j.input as { commands?: Array<{ id: string; argv: string[] }>; continueOnFailure?: boolean }).commands ?? [];
  const isRed = (j: JobSpec) => j.checkout !== undefined && "write" in j.checkout;
  /** The regression test jobs, in order: `red` or `green`, and the tests each ran. */
  const ran = (sim: { jobs: JobSpec[] }) =>
    sim.jobs.filter((j) => commandsOf(j)[0]?.id.startsWith("finding-test") === true).map((j) => `${isRed(j) ? "red" : "green"} ${commandsOf(j).map((c) => Number(/TestPinned(\d+)/.exec(c.argv.join(" "))![1])).join(",")}`);
  const COMPLETE = { type: "stop", stop: { reason: "complete" } };
  const finished = (sim: ReturnType<typeof simulate>) => {
    expect(sim.decision.action).toMatchObject(COMPLETE);
    expect(sim.supervised).toEqual([]);
    expect(sim.ledger.findings.map((f) => f.state)).toEqual(sim.ledger.findings.map(() => "fixed"));
  };

  it("runs every waiting test in one checkout: two jobs for five findings instead of ten", () => {
    const list = tests(5);
    const sim = simulate(scenario(list));
    finished(sim);
    expect(ran(sim)).toEqual(["red 1,2,3,4,5", "green 1,2,3,4,5"]);
    const [red, green] = sim.jobs.filter((j) => commandsOf(j)[0]?.id.startsWith("finding-test") === true);
    expect(red!.checkout).toEqual({ from: "candidate", write: list.map((t) => ({ path: t.path, content: t.content })) });
    expect(green!.checkout).toEqual({ from: "candidate" });
    // One command per test, under its issue's id, and a failing one does not stop the next.
    expect(red!.input).toMatchObject({ continueOnFailure: true, commands: list.map((t, i) => ({ id: `finding-test-I${i + 1}`, argv: PROFILE.runner.argv({ package: "./pkg/timestamp", name: t.name }), timeoutMs: PROFILE.regressionTimeoutMs })) });
    // Each finding is pinned to its own run.
    expect(new Set(sim.ledger.findings.map((f) => f.reproduction!.red)).size).toBe(5);
    // The validator judges the batch as the graph did: without one test's run in it, the change does not hold.
    const digest = sim.evidence.at(-1)!.candidateDigest!;
    const evaluate = (evidence: EvidenceRecord[]) =>
      validatorById("open-code-review")!.evaluate({
        requirementId: "code-review",
        statement: "s",
        evidence: evidence.filter((e) => e.candidateDigest === undefined || e.candidateDigest === digest),
        history: evidence.filter((e) => e.candidateDigest !== undefined && e.candidateDigest !== digest),
        candidateDigest: digest,
        config: BANYANDB,
        receipts: sim.receipts,
        validatorBindings: createGraph().describe(BANYANDB).defaultValidators,
      });
    expect(evaluate(sim.evidence)).toMatchObject({ status: "passed" });
    const greenOf3 = (e: EvidenceRecord) => {
      const p = e.payload as { command?: { id?: string }; checkout?: { written?: unknown } };
      return p.command?.id === "finding-test-I3" && p.checkout?.written === undefined;
    };
    expect(evaluate(sim.evidence.filter((e) => !greenOf3(e)))).toMatchObject({ status: "failed" });
    // Left with files changed, the batched run proves nothing.
    const mutated = sim.evidence.map((e) => (greenOf3(e) ? { ...e, payload: { ...(e.payload as object), checkout: { ...(e.payload as { checkout: object }).checkout, mutations: ["x"] } } } : e));
    expect(evaluate(mutated)).toMatchObject({ status: "failed" });
  });

  it("splits at the bounds: 16 commands, and four hours when every test times out", () => {
    const waiting = tests(20).map((test, i) => ({ id: `I${i + 1}`, test }));
    const sizes = (profile: typeof PROFILE) => {
      const out: number[] = [];
      for (let left = waiting; left.length > 0; left = left.slice(out.at(-1))) {
        const batch = testBatch(profile, left, true);
        const job = findingTestBatchJob(profile, batch, true);
        expect(checkoutWriteProblem((job.checkout as { write: unknown }).write)).toBeUndefined();
        out.push(batch.length);
      }
      return out;
    };
    expect(sizes({ ...PROFILE, regressionTimeoutMs: 60_000 })).toEqual([16, 4]);
    expect(sizes({ ...PROFILE, regressionTimeoutMs: 30 * 60_000 })).toEqual([8, 8, 4]);
    expect(sizes({ ...PROFILE, regressionTimeoutMs: 5 * 60 * 60_000 })).toEqual(Array(20).fill(1));
    // The graph runs the split: the shipped profile's tests may take 30 minutes each.
    expect(PROFILE.regressionTimeoutMs).toBe(30 * 60_000);
    const sim = simulate(scenario(tests(10)));
    finished(sim);
    expect(ran(sim)).toEqual(["red 1,2,3,4,5,6,7,8", "red 9,10", "green 1,2,3,4,5,6,7,8", "green 9,10"]);
  });

  it("keeps tests that share a path, a parent path or a command out of one checkout", () => {
    const [a, b, c, d] = tests(4) as [Test, Test, Test, Test];
    const ids = (list: Test[], red: boolean) => testBatch(PROFILE, list.map((test, i) => ({ id: `I${i + 1}`, test })), red).map((w) => w.id);
    expect(ids([a, { ...b, path: a.path }, c], true)).toEqual(["I1", "I3"]);
    expect(ids([a, { ...b, path: `${a.path}/x_test.go` }, c], true)).toEqual(["I1", "I3"]);
    // The same name in the same package is the same command: its run would not say whose file it ran.
    expect(ids([a, { ...b, name: a.name }, c], true)).toEqual(["I1", "I3"]);
    // On the change as it is nothing is written, so one file may hold several tests.
    expect(ids([a, { ...b, path: a.path }, c, d], false)).toEqual(["I1", "I2", "I3", "I4"]);
  });

  it("runs a test alone when its batch did not prove it: a file that does not build costs no finding its reproduction", () => {
    const sim = simulate(
      scenario(tests(3), {
        // The second file does not build, so neither does the third's package with it; alone, only the second fails.
        testTrouble: (name, job) => (isRed(job) && (commandsOf(job).length > 1 ? !name.includes("01") : name.includes("02")) ? "build-failed" : undefined),
      }, [{ output: RECORD }]),
      (reason) => reason.includes("could not reproduce 1 behavioral finding(s)"),
    );
    expect(ran(sim)).toEqual(["red 1,2,3", "red 2", "red 3"]);
    expect(sim.ledger.findings.map((f) => f.reproduction?.test.path)).toEqual(["pkg/timestamp/pinned_1_test.go", undefined, "pkg/timestamp/pinned_3_test.go"]);
    expect(sim.ledger.findings[1]!.unreproduced!.observed).toContain("its run reports build-failed");
  });

  it("reruns alone what a changed file or a timeout in the batch left unproven", () => {
    for (const half of ["red", "green"] as const) {
      const inHalf = (job: JobSpec) => isRed(job) === (half === "red") && commandsOf(job).length > 1;
      const other = half === "red" ? "green 1,2,3" : "red 1,2,3";
      const order = (own: string[]) => (half === "red" ? [...own, other] : [other, ...own]);
      // The second test changes a file, which the controller records on its run and every later one.
      const changed = simulate(scenario(tests(3), { testTrouble: (name, job) => (inHalf(job) && name.includes("02") ? "mutates" : undefined) }));
      finished(changed);
      expect(ran(changed)).toEqual(order([`${half} 1,2,3`, `${half} 2`, `${half} 3`]));
      const slow = simulate(scenario(tests(3), { testTrouble: (name, job) => (inHalf(job) && name.includes("02") ? "timeout" : undefined) }));
      finished(slow);
      expect(ran(slow)).toEqual(order([`${half} 1,2,3`, `${half} 2`]));
    }
  });

  it("sends the change back on a batched assertion failure without running the test again", () => {
    const list = tests(3);
    let fails = true;
    const sim = simulate(
      scenario(list, { findingTests: { [list[1]!.name]: { get green() { return fails ? ("fail" as const) : ("pass" as const); } } } }, [
        { output: RECORD, files: { ...filesOf(list), [SCHEDULER]: FIX_AGAIN } },
        { output: RECORD, get files() { fails = false; return { [SCHEDULER]: `${FIX_AGAIN}// and again\n` }; } },
      ]),
    );
    finished(sim);
    expect(ran(sim)).toEqual(["red 1,2,3", "green 1,2,3", "green 1,2,3"]);
    const works = sim.jobs.filter((j) => j.purpose === "work");
    expect(assignmentOf(works.at(-1)!)).toContain(`I2's regression test \`${list[1]!.name}\``);
    expect(assignmentOf(works.at(-1)!)).not.toContain(`I1's regression test \`${list[0]!.name}\` in \`${list[0]!.path}\`: regression test`);
  });

  it("runs each test alone after a batch's checkout failed, and escalates only a test that cannot run alone", () => {
    const sim = simulate(scenario(tests(3), { testJobFails: (job) => isRed(job) && commandsOf(job).length > 1 }));
    finished(sim);
    expect(ran(sim)).toEqual(["red 1,2,3", "red 1", "red 2", "red 3", "green 1,2,3"]);
    expect(() => simulate(scenario(tests(2), { testJobFails: (job) => isRed(job) && job.checkout !== undefined && "write" in job.checkout && job.checkout.write!.some((w) => w.path.includes("pinned_2")) }))).toThrow(
      /a behavioral finding's regression test could not run on the reviewed change with only it added: checkout failed: cannot write a test/,
    );
  });

  it("counts evidence recorded one test per job before 0.49.0: a run moved onto it repeats nothing", () => {
    const list = tests(3);
    const sim = simulate(scenario(list));
    const batch = (e: EvidenceRecord) => /^finding-test-I(\d)$/.exec((e.payload as { command?: { id?: string } }).command?.id ?? "");
    // The same runs as 0.48 recorded them: the plain id, and only the test's own file written.
    const old = sim.evidence.map((e) => {
      const m = batch(e);
      if (m === null) return e;
      const p = e.payload as { command: object; checkout: { written?: Array<{ path: string }> } };
      const own = list[Number(m[1]) - 1]!.path;
      return { ...e, payload: { ...p, command: { ...p.command, id: "finding-test" }, checkout: { ...p.checkout, ...(p.checkout.written !== undefined ? { written: p.checkout.written.filter((w) => w.path === own) } : {}) } } };
    });
    const digest = sim.evidence.at(-1)!.candidateDigest!;
    const ledger = findingLedger(old, { receipts: sim.receipts, bindings: createGraph().describe(BANYANDB).defaultValidators, profile: PROFILE });
    expect(ledger.findings.map((f) => [f.state, f.reproduction?.test.path])).toEqual(list.map((t) => ["fixed", t.path]));
    for (const t of list) expect(regressionState(old, PROFILE, t, digest).kind).toBe("holds");
    // A run alone is judged as it always was: one that left files changed is a failure, not a reason to run again.
    const dirty = old.map((e) => ((e.payload as { command?: { id?: string } }).command?.id === "finding-test" ? { ...e, payload: { ...(e.payload as object), checkout: { ...(e.payload as { checkout: object }).checkout, mutations: ["x"] } } } : e));
    expect(regressionState(dirty, PROFILE, list[0]!, digest)).toMatchObject({ kind: "problem", problem: expect.stringContaining("left files changed: x") });
  });
});

describe("formatting, testing rules and pinned tests (0.30.0)", () => {
  // A synthetic formatter: two or more spaces inside a line become one, as a layout-only formatter would align or unalign fields.
  const tidy = (text: string): string => text.replace(/([^\s]) {2,}/g, "$1 ");
  const FORMATTED_PROFILE = { ...(BANYANDB as object), format: [{ paths: ["**/*.go"], argv: ["gofmt", "-w", "{file}"] }] };
  const RULES = ["Tests of storage behaviour run against the repository's real storage engine, never a substitute."];
  const RULED_PROFILE = { ...FORMATTED_PROFILE, testing: { rules: RULES } };
  const PROOF_TEXT = 'package timestamp\n\nimport "testing"\n\nfunc TestArbiterRunning(t *testing.T) {\n\tgot  :=  Status(generatedLimit,  true)\n\tif got != "running" {\n\t\tt.Fatal(got)\n\t}\n}\n';
  const PROOF = { path: "pkg/timestamp/arbiter_running_test.go", name: "TestArbiterRunning", content: PROOF_TEXT, expect: "fail" as const, shows: "Status at the limit while running is wrong." };
  const BEHAVIORAL = verdict("F1", "confirmed", { behavioral: true });
  const NOT_FAILING = { reproductions: [{ finding: "I1", outcome: "reproduced", test: { path: "pkg/timestamp/try_test.go", name: "TestTry", content: "package timestamp\n" }, attempt: "tried", observed: "it passes" }] };
  const FIX_AGAIN = `${FIXED}// tells running apart at the limit\n`;
  /** Round 1 confirms F1, behavioral; the implementer's test does not fail; the arbiter rules review-stands with a proof test. */
  const scenario = (extra: { fixes: Reply[]; arbiter?: Reply[]; rules?: Reply[] } & Partial<Scenario>): Scenario => {
    const { fixes, arbiter, rules, ...rest } = extra;
    return {
      profile: FORMATTED_PROFILE,
      format: tidy,
      results: {
        "decision-record-v2": [...PLAN_AND_FIX(), { output: RECORD }, ...fixes],
        "code-review-v3": [{ output: pass([FINDING]) }, { output: pass([], [["F1", "still_present"]]) }, { output: pass([], [["I1", "resolved"]]) }],
        "finding-verification-v2": [{ output: { verdicts: [BEHAVIORAL] } }],
        "finding-reproduction-v1": [{ output: NOT_FAILING }],
        "design-ruling-v1": arbiter ?? [{ output: ruling({ ruling: "review-stands", proofTests: [PROOF] }) }],
        ...(rules !== undefined ? { "proof-rules-v1": rules } : {}),
      },
      findingTests: { TestTry: { red: "pass" } },
      proofs: { [PROOF.name]: "fail" },
      supervisor: [enter, back, leaveTo("fix"), back],
      ...rest,
    };
  };
  const formatJobs = (jobs: JobSpec[]) => jobs.filter((j) => (j.input as { commands?: Array<{ id: string }> }).commands?.[0]?.id.startsWith("pin-format-"));
  const proofJobs = (jobs: JobSpec[]) => jobs.filter((j) => (j.input as { commands?: Array<{ id: string }> }).commands?.[0]?.id === "proof-test");

  it("checks the format and testing fields and wraps an integration test's runs", () => {
    const p = parseProfile({ ...(BANYANDB as object), format: [{ paths: ["**/*.go"], argv: ["gofmt", "-w", "{file}"] }], testing: { rules: RULES, integration: { names: "^TestIT", wrapper: ["sh", "-c", 'start-db; "$@"', "it"], convention: "Integration tests carry the it build tag." } } });
    expect(p.testingRules).toEqual(RULES);
    expect(formattersFor(p, "pkg/a/b_test.go")).toHaveLength(1);
    expect(formattersFor(p, "ui/a.ts")).toEqual([]);
    const plain = PROFILE.runner.argv({ package: "./pkg/a", name: "TestITStore" });
    expect(p.runner.argv({ package: "./pkg/a", name: "TestITStore" })).toEqual(["sh", "-c", 'start-db; "$@"', "it", ...plain]);
    expect(p.runner.argv({ package: "./pkg/a", name: "TestStore" })).toEqual(PROFILE.runner.argv({ package: "./pkg/a", name: "TestStore" }));
    expect(PROFILE.testingRules).toEqual([]);
    expect(testingGuidance(PROFILE)).toEqual([]);
    const bad = (over: object) => () => parseProfile({ ...(BANYANDB as object), ...over });
    expect(bad({ format: [] })).toThrow(/format must list 1 to 16 formatters/);
    expect(bad({ format: [{ paths: ["**/*.go"], argv: ["gofmt", "-w"] }] })).toThrow(/must name the file to format as \{file\}/);
    expect(bad({ format: [{ paths: ["../x.go"], argv: ["f", "{file}"] }] })).toThrow(/must be repository-relative/);
    expect(bad({ format: [{ paths: ["*.go"], argv: ["f", "{file}"], when: "x" }] })).toThrow(/format\[0\]\.when is not a formatter field/);
    expect(bad({ testing: { rules: [""] } })).toThrow(/testing.rules must be a list/);
    expect(bad({ testing: { style: [] } })).toThrow(/testing.style is not a testing field/);
    expect(bad({ testing: { integration: { names: "(", wrapper: ["sh"], convention: "c" } } })).toThrow(/is not a regular expression/);
    expect(bad({ testing: { integration: { names: "^TestIT", wrapper: [], convention: "c" } } })).toThrow(/testing.integration.wrapper/);
    expect(bad({ testing: { integration: { names: "^TestIT", wrapper: ["sh"] } } })).toThrow(/testing.integration.convention is required/);
    expect(bad({ commands: [{ id: "pin-format-x", argv: ["true"], requirement: "builds" }] })).toThrow(/is reserved/);
  });

  it("reads a content's formatted form from a formatter job on the same candidate only", () => {
    const p = parseProfile(FORMATTED_PROFILE);
    const job = formatJob(p, "fix", PROOF.path, PROOF_TEXT);
    const commands = (job.input as { commands: Array<{ id: string; argv: string[] }> }).commands;
    const record = (c: { id: string; argv: string[] }, i: number, digest: string, report?: string): EvidenceRecord => ({
      ref: `f-${digest}-${i}`,
      kind: "command",
      candidateDigest: digest,
      payload: {
        command: { id: c.id, argv: c.argv, exitCode: 0, stdoutTail: "", stderrTail: "", ...(report !== undefined ? { report: { text: report, truncated: false } } : {}) },
        checkout: { from: "candidate", base: "b", commit: `c-${digest}`, paths: [], prepared: true, mutations: [], phase: "run" },
        producer: { operationId: `op-${digest}`, stageId: "fix", purpose: "check", readOnly: true, kind: "command" },
      },
    });
    const ran = commands.map((c, i) => record(c, i, "d1", c.id === "pin-format-read" ? tidy(PROOF_TEXT) : undefined));
    expect(formatOutcome(ran, p, PROOF.path, PROOF_TEXT, "d1")).toEqual({ kind: "formatted", text: tidy(PROOF_TEXT) });
    // The formatter's own output counts as formatted on that candidate; on another candidate both are formatted again.
    expect(formatOutcome(ran, p, PROOF.path, tidy(PROOF_TEXT), "d1")).toEqual({ kind: "formatted", text: tidy(PROOF_TEXT) });
    expect(formatOutcome(ran, p, PROOF.path, PROOF_TEXT, "d2")).toEqual({ kind: "pending" });
    expect(formatOutcome(ran, p, "ui/a.ts", PROOF_TEXT, "d1")).toEqual({ kind: "none" });
    const failed = [record(commands[0]!, 0, "d1"), { ...record(commands[1]!, 1, "d1"), payload: { ...(record(commands[1]!, 1, "d1").payload as object), command: { id: commands[1]!.id, argv: commands[1]!.argv, exitCode: 2, stdoutTail: "", stderrTail: "syntax error" } } }];
    expect(formatOutcome(failed, p, PROOF.path, PROOF_TEXT, "d1")).toMatchObject({ kind: "failed" });
  });

  it("formats the arbiter's proof test before it runs, and pins the formatted bytes", () => {
    const formattedProof = tidy(PROOF_TEXT);
    const sim = simulate(scenario({ fixes: [{ output: RECORD, files: { [PROOF.path]: formattedProof, [SCHEDULER]: FIX_AGAIN } }] }));
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    // The implementer's own test was formatted too, before it ran on the reviewed change (since 0.50.0).
    expect(formatJobs(sim.jobs)[0]).toMatchObject({ stageId: "fix" });
    const fmt = formatJobs(sim.jobs).find((j) => j.stageId === "arbitrate");
    const [proof] = proofJobs(sim.jobs);
    // The copy is written by the job's first command, after the checkout's preparation, never by the checkout itself.
    expect(fmt).toMatchObject({ stageId: "arbitrate", kind: "command", readOnly: true, checkout: { from: "candidate" } });
    const commands = (fmt!.input as { commands: Array<{ id: string; argv: string[] }> }).commands;
    expect(commands.map((c) => c.id)).toEqual(["pin-format-write", "pin-format-1", "pin-format-read"]);
    expect(commands[0]!.argv.slice(4)).toEqual([formatPath(PROOF.path, PROOF_TEXT), PROOF_TEXT]);
    expect(commands[1]!.argv).toEqual(["gofmt", "-w", formatPath(PROOF.path, PROOF_TEXT)]);
    expect(sim.jobs.indexOf(fmt!)).toBeLessThan(sim.jobs.indexOf(proof!));
    expect(proof!.checkout).toEqual({ from: "candidate", write: [{ path: PROOF.path, content: formattedProof }] });
    expect(sim.ledger.findings[0]).toMatchObject({ state: "fixed", reproduction: { by: "R1", test: { path: PROOF.path, content: formattedProof } } });
    const arbiter = arbiterJobs(sim.jobs)[0]!;
    expect(assignmentOf(arbiter)).toContain("- Formatting: write every file as the repository's formatter leaves it (`gofmt -w {file}` for **/*.go)");
    expect(assignmentOf(arbiter)).toContain("a review-stands ruling pins the formatted bytes");
    const works = sim.jobs.filter((j) => j.purpose === "work");
    expect(assignmentOf(works.at(-1)!)).toContain("only the repository's formatter (`gofmt -w {file}`) may change it, never a token or a value");
  });

  it("holds a pinned test that differs only in formatting, and sends back a token change", () => {
    // The implementer's version of the proof test re-aligns it; the formatter leaves both the same. Both are formatted on
    // the change being checked, so a formatter configuration the change alters applies to both.
    const realigned = tidy(PROOF_TEXT).replace("got := Status", "got    := Status");
    const held = simulate(scenario({ fixes: [{ output: RECORD, files: { [PROOF.path]: realigned, [SCHEDULER]: FIX_AGAIN } }] }));
    expect(held.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(held.jobs.filter((j) => j.purpose === "work")).toHaveLength(3);
    expect(formatJobs(held.jobs).filter((j) => j.stageId === "fix").map((j) => (j.input as { commands: Array<{ argv: string[] }> }).commands[0]!.argv[5])).toEqual(["package timestamp\n", tidy(PROOF_TEXT), realigned]);
    // A changed value is not formatting: the change goes back, naming the first differing line.
    const changed = tidy(PROOF_TEXT).replace('!= "running"', '!= "timed out"');
    const back = simulate(scenario({ fixes: [{ output: RECORD, files: { [PROOF.path]: changed, [SCHEDULER]: FIX_AGAIN } }, { output: RECORD, files: { [PROOF.path]: tidy(PROOF_TEXT) } }] }));
    expect(back.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const works = back.jobs.filter((j) => j.purpose === "work");
    expect(assignmentOf(works.at(-1)!)).toContain("differs from the bytes that failed on the reviewed change beyond formatting: `gofmt -w {file}` leaves the two different (first at line 7)");
    expect(assignmentOf(works.at(-1)!)).toContain("Keep that file's tokens and values as they failed on the reviewed change");
  });

  it("compares exact bytes when the profile declares no formatter, and says how to allow formatting", () => {
    const realigned = PROOF_TEXT.replace("got  :=", "got :=");
    const sim = simulate(scenario({ profile: BANYANDB, fixes: [{ output: RECORD, files: { [PROOF.path]: realigned, [SCHEDULER]: FIX_AGAIN } }, { output: RECORD, files: { [PROOF.path]: PROOF_TEXT } }] }));
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(formatJobs(sim.jobs)).toEqual([]);
    const works = sim.jobs.filter((j) => j.purpose === "work");
    expect(assignmentOf(works.at(-1)!)).toContain("The profile declares no formatter for it (`format`), so even a whitespace change counts: restore the pinned bytes");
  });

  it("raises the regression-test approval when the implementer cannot keep a pinned test with the checks, and takes the operator's approval once proven", () => {
    const pinned = tidy(PROOF_TEXT);
    const mine = pinned.replace("t.Fatal(got)", 't.Fatalf("got %s", got)');
    const blocked: DecisionRecord = { ...RECORD, status: "blocked", summary: `Blocked: ${PROOF.path} as pinned fails the linter.`, draftComment: `May ${PROOF.path} use Fatalf, as the linter requires?` };
    const sim = simulate(
      scenario({
        fixes: [{ output: blocked, files: { [PROOF.path]: mine, [SCHEDULER]: FIX_AGAIN } }, { output: { ...RECORD, pinReverts: [{ finding: "I1", patch: SCHEDULER_REVERT }] } }],
        pinApprovals: [{ decision: "approve", inputs: { finding: "I1", note: "the linter's rule wins" } }],
        resumeCommand: "graphloom hub resume s-1",
      }),
    );
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const stop = sim.decisions.find((d) => d.action.type === "stop" && d.action.stop.reason === "regression test pin needs the operator")!;
    const blocker = (stop.action as { stop: { blocker: string; retryable: boolean } }).stop;
    expect(blocker.retryable).toBe(false);
    expect(blocker.blocker).toContain('graphloom hub resume s-1 --approve regression-test --input finding=I1 --input note="…"');
    expect(blocker.blocker).toContain('graphloom hub resume s-1 --decline regression-test --reason "…"');
    expect(blocker.blocker).toContain(`The implementer: May ${PROOF.path} use Fatalf`);
    const works = sim.jobs.filter((j) => j.purpose === "work");
    expect(assignmentOf(works.at(-1)!)).toContain(`The operator (maintainer) approved replacing the pinned regression test(s) I1 (${PROOF.path}) with your version: the linter's rule wins`);
    expect(assignmentOf(works.at(-1)!)).toContain('Add "pinReverts" to your decision record');
    // The approved version failed by assertion with the finding's fix reverted before the pin moved to it.
    const reverted = sim.jobs.find((j) => j.checkout !== undefined && "revertPatch" in j.checkout)!;
    expect(reverted).toMatchObject({ stageId: "fix", readOnly: true, checkout: { from: "candidate", revertPatch: SCHEDULER_REVERT } });
    expect((reverted.input as { commands: Array<{ id: string }> }).commands[0]!.id).toBe("finding-test");
    expect(sim.ledger.findings[0]).toMatchObject({ state: "fixed", reproduction: { test: { content: mine }, approved: { operator: "maintainer", red: expect.any(String) } } });
    expect(sim.body).toContain("The operator (maintainer) approved the change's version of the file in place of those bytes (the linter's rule wins); that version fails by assertion with the finding's fix reverted and passes with the fix.");
  });

  it("hands the operator's decline to the implementer: the pinned bytes stand", () => {
    const pinned = tidy(PROOF_TEXT);
    const mine = pinned.replace("t.Fatal(got)", 't.Fatalf("got %s", got)');
    const blocked: DecisionRecord = { ...RECORD, status: "blocked", summary: `Blocked: ${PROOF.path} as pinned fails the linter.` };
    const sim = simulate(
      scenario({
        fixes: [{ output: blocked, files: { [PROOF.path]: mine, [SCHEDULER]: FIX_AGAIN } }, { output: RECORD, files: { [PROOF.path]: pinned } }],
        pinApprovals: [{ decision: "decline", reason: "keep the test; exclude nothing, fix the linter finding in production code" }],
      }),
    );
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const works = sim.jobs.filter((j) => j.purpose === "work");
    expect(assignmentOf(works.at(-1)!)).toContain(`The operator (maintainer) keeps the pinned regression test(s) I1 (${PROOF.path}) as pinned: keep the test; exclude nothing`);
    expect(sim.ledger.findings[0]).toMatchObject({ state: "fixed", reproduction: { test: { content: pinned } } });
  });

  it("checks proof tests against the profile's testing rules before they run; a breach goes back to the arbiter", () => {
    const breach = { output: { tests: [{ path: PROOF.path, complies: false, rule: RULES[0], why: "It shells out to another engine." }] } };
    const ok = { output: { tests: [{ path: PROOF.path, complies: true, rule: "", why: "It runs against the real engine." }] } };
    const formattedProof = tidy(PROOF_TEXT);
    const sim = simulate(
      scenario({
        profile: RULED_PROFILE,
        arbiter: [{ output: ruling({ ruling: "review-stands", proofTests: [PROOF] }) }, { output: ruling({ ruling: "review-stands", proofTests: [PROOF] }) }],
        rules: [breach, ok],
        fixes: [{ output: RECORD, files: { [PROOF.path]: formattedProof, [SCHEDULER]: FIX_AGAIN } }],
      }),
    );
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const [first, revision] = arbiterJobs(sim.jobs).filter((j) => j.resultSchema === "design-ruling-v1");
    expect(assignmentOf(first!)).toContain("The repository's testing rules, which every test you write follows:");
    expect(assignmentOf(first!)).toContain(`- ${RULES[0]}`);
    expect(assignmentOf(first!)).toContain("An independent check reads each proof test against these rules before it runs");
    expect(assignmentOf(revision!)).toContain(`proof test TestArbiterRunning (${PROOF.path}) breaks the repository's testing rule "${RULES[0]}": It shells out to another engine.`);
    const checks = sim.jobs.filter((j) => j.resultSchema === "proof-rules-v1");
    expect(checks).toHaveLength(2);
    expect(checks[0]).toMatchObject({ stageId: "arbitrate", purpose: "verify", readOnly: true, input: { harness: "claude-code" } });
    expect(assignmentOf(checks[0]!)).toContain(formattedProof.split("\n")[5]!);
    // The proof test ran only after the check passed.
    expect(sim.jobs.indexOf(proofJobs(sim.jobs)[0]!)).toBeGreaterThan(sim.jobs.indexOf(checks[1]!));
    const works = sim.jobs.filter((j) => j.purpose === "work");
    expect(assignmentOf(works[0]!)).toContain(`- ${RULES[0]}`);
  });

  it("runs every job of a role with the role's model and effort (0.45.0)", () => {
    const harnesses = {
      implementer: { harness: "claude-code", model: "claude-sonnet-5-6", effort: "high" },
      verifier: { harness: "claude-code", model: "claude-sonnet-5-6", effort: "medium" },
      reviewer: { harness: "codex", model: "gpt-6.3-astra", effort: "medium" },
      arbiter: { harness: "codex", model: "gpt-6.3-astra", effort: "medium" },
    };
    const ruled = simulate(
      scenario({
        profile: { ...RULED_PROFILE, harnesses },
        arbiter: [{ output: ruling({ ruling: "review-stands", proofTests: [PROOF] }) }],
        rules: [{ output: { tests: [{ path: PROOF.path, complies: true, rule: "", why: "It runs against the real engine." }] } }],
        fixes: [{ output: RECORD, files: { [PROOF.path]: tidy(PROOF_TEXT), [SCHEDULER]: FIX_AGAIN } }],
      }),
    );
    expect(ruled.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const options = (jobs: JobSpec[]) =>
      Object.fromEntries(
        jobs
          .filter((j) => j.kind === "agent")
          .map((j) => {
            const { harness, harnessOptions } = j.input as { harness: string; harnessOptions?: object };
            return [`${j.purpose} ${j.resultSchema}`, { harness, ...harnessOptions }];
          }),
      );
    expect(options(ruled.jobs)).toEqual({
      "diagnostic decision-record-v2": harnesses.implementer,
      "work decision-record-v2": harnesses.implementer,
      "review code-review-v3": harnesses.reviewer,
      "diagnostic finding-verification-v2": harnesses.verifier,
      "review design-ruling-v1": harnesses.arbiter,
      "verify finding-reproduction-v1": harnesses.implementer,
      "verify proof-rules-v1": harnesses.verifier,
      "diagnostic issue-acceptance-v1": harnesses.verifier,
    });
  });

  it("offers Arbitrate on every Fix handover while a design conflict has no ruling, required only on the conflict's own", () => {
    const seen: Array<{ reason: string; offers?: SuperviseSpec["offers"] }> = [];
    const capture: Supervisor = ({ reason, offers }) => {
      seen.push({ reason, ...(offers !== undefined ? { offers } : {}) });
      throw new Error("captured");
    };
    expect(() =>
      simulate({
        results: {
          "decision-record-v2": [...PLAN_AND_FIX(), { output: RECORD, files: { [SCHEDULER]: FIX_AGAIN } }],
          "code-review-v3": [{ output: pass([FINDING]) }, { output: pass([], [["F1", "still_present"]]) }],
          "finding-verification-v2": [{ output: { verdicts: [BEHAVIORAL] } }],
          "finding-reproduction-v1": [{ output: { reproductions: [{ finding: "I1", outcome: "cannot-reproduce", test: { path: "", name: "", content: "" }, attempt: "needs the real engine", observed: "no engine here" }] } }],
        },
        greenFails: Array.from({ length: 30 }, (_, i) => i + 2),
        supervisor: [capture],
      }),
    ).toThrow("captured");
    expect(seen[0]!.reason).toMatch(/^Fix still fails after \d+ corrections/);
    expect(seen[0]!.offers).toEqual([{ stageId: "arbitrate", reason: expect.stringContaining("1 design conflict(s) without a ruling (I1)"), requiredBeforeStop: false }]);
  });
});

describe("approving the change's version of pinned regression tests (0.34.0)", () => {
  // Two behavioral findings, each with a regression test that failed on the reviewed change. The base then removed the
  // API both tests call, so the change can only keep them ported to its replacement: the files differ from the pins.
  const OTHER = { path: SCHEDULER, start_line: 3, end_line: 3, category: "bug", severity: "high", content: "Status reports ok for a negative elapsed time.", evidence: "Status(-1, false) reports ok.", distinct: true };
  const test = (name: string, file: string, call: string) => ({ path: `pkg/timestamp/${file}`, name, content: `package timestamp\n\nimport "testing"\n\nfunc ${name}(t *testing.T) {\n\tif ${call} {\n\t\tt.Fatal("wrong")\n\t}\n}\n` });
  const A = test("TestRunningAtLimit", "running_limit_test.go", 'Status(generatedLimit, true) != "running"');
  const B = test("TestNegativeElapsed", "negative_elapsed_test.go", 'Status(-1, false) == "ok"');
  // The same tests against the API the base moved to.
  const port = (t: typeof A) => ({ ...t, content: t.content.replace("Status(", "Evaluate(") });
  const A2 = port(A);
  const B2 = port(B);
  const BEHAVIORAL = (finding: string) => verdict(finding, "confirmed", { behavioral: true });
  const reproduced = { reproductions: [A, B].map((t, i) => ({ finding: `I${i + 1}`, outcome: "reproduced", test: t, attempt: "shown", observed: "--- FAIL" })) };
  const FIX_AGAIN = `${FIXED}// tells running apart at the limit\n`;
  const ported = { [A.path]: A2.content, [B.path]: B2.content, [SCHEDULER]: FIX_AGAIN };
  const reverts = (...ids: string[]) => ({ ...RECORD, pinReverts: ids.map((finding) => ({ finding, patch: SCHEDULER_REVERT })) });
  const scenario = (fixes: Reply[], extra: Partial<Scenario> = {}): Scenario => ({
    results: {
      "decision-record-v2": [...PLAN_AND_FIX(), ...fixes],
      "code-review-v3": [{ output: pass([FINDING, OTHER]) }, { output: pass([], [["F1", "still_present"], ["F2", "still_present"]]) }, { output: pass([], [["I1", "resolved"], ["I2", "resolved"]]) }],
      "finding-verification-v2": [{ output: { verdicts: [BEHAVIORAL("F1"), BEHAVIORAL("F2")] } }],
      "finding-reproduction-v1": [{ output: reproduced }],
    },
    resumeCommand: "graphloom hub resume s-1",
    ...extra,
  });
  const pinStops = (sim: ReturnType<typeof simulate>) =>
    sim.decisions.flatMap((d) => (d.action.type === "stop" && d.action.stop.reason === "regression test pin needs the operator" ? [d.action.stop.blocker ?? ""] : []));
  const revertedJobs = (jobs: JobSpec[]) => jobs.filter((j) => j.checkout !== undefined && "revertPatch" in j.checkout && (j.input as { commands: Array<{ id: string }> }).commands[0]!.id === "finding-test");
  const works = (sim: ReturnType<typeof simulate>) => sim.jobs.filter((j) => j.purpose === "work");

  it("declares a finding list in the approval's input", () => {
    const approval = createGraph().describe(BANYANDB).approvals!.find((a) => a.id === "regression-test")!;
    const pattern = new RegExp(`^(?:${approval.inputs!.find((i) => i.name === "finding")!.pattern!})$`);
    expect(["I2", "I2,I9,I12", "F1,I3"].every((v) => pattern.test(v))).toBe(true);
    expect(["I2,", "I2 I9", "I2;I9", ""].some((v) => pattern.test(v))).toBe(false);
    expect(approvedFindings(" I2, I9 ,F9,I12")).toEqual(["F2", "F9", "F12"]);
  });

  it("moves only the approved finding's pin, once its version fails with the fix reverted; the next stop names the rest", () => {
    const sim = simulate(
      scenario([{ output: RECORD, files: ported }, { output: RECORD }, { output: RECORD }, { output: reverts("I1") }, { output: RECORD }, { output: reverts("I1", "I2") }], {
        pinApprovals: [{ decision: "approve", inputs: { finding: "I1", note: "the base removed Status" } }, { decision: "approve", inputs: { finding: "I2" } }],
      }),
    );
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const [first, second, ...rest] = pinStops(sim);
    expect(rest).toEqual([]);
    // After the corrections ran out the stop names both, with one command for both.
    expect(first).toContain("the change still does not keep the pinned regression test(s) after 2 corrections");
    expect(first).toContain('graphloom hub resume s-1 --approve regression-test --input finding=I1,I2 --input note="…"');
    // The approval of I1 is honoured after that stop: only I2 is left.
    expect(second).toContain('--input finding=I2 --input note="…"');
    expect(second).toContain(B.path);
    expect(second).not.toContain(A.path);
    // Each approved version ran with the fix reverted, on the change as it is, before its pin moved.
    expect(revertedJobs(sim.jobs).map((j) => (j.input as { commands: Array<{ argv: string[] }> }).commands[0]!.argv.join(" "))).toEqual([
      expect.stringContaining(A.name),
      expect.stringContaining(B.name),
    ]);
    // The implementer is asked for the patch that undoes each approved finding's fix, one approval at a time.
    expect(assignmentOf(works(sim)[4]!)).toContain('The operator\'s approval of your version of a pinned regression test is not proven yet: I1: your decision record gives no "pinReverts" patch for it.');
    expect(assignmentOf(works(sim)[5]!)).toContain('not proven yet: I2: your decision record gives no "pinReverts" patch for it.');
    expect(sim.ledger.findings.map((f) => f.reproduction)).toEqual([
      expect.objectContaining({ test: A2, approved: expect.objectContaining({ operator: "maintainer", note: "the base removed Status", red: expect.any(String) }) }),
      expect.objectContaining({ test: B2, approved: expect.objectContaining({ operator: "maintainer", red: expect.any(String) }) }),
    ]);
    expect(sim.ledger.findings.map((f) => f.state)).toEqual(["fixed", "fixed"]);
    expect(sim.body).toContain("The operator (maintainer) approved the change's version of the file in place of those bytes (the base removed Status); that version fails by assertion with the finding's fix reverted");
  });

  it("takes a list of findings in one approval", () => {
    const sim = simulate(
      scenario([{ output: RECORD, files: ported }, { output: RECORD }, { output: RECORD }, { output: reverts("I1", "I2") }], {
        pinApprovals: [{ decision: "approve", inputs: { finding: "I1,I2", note: "ported to Evaluate" } }],
      }),
    );
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(pinStops(sim)).toHaveLength(1);
    // Each run names the finding whose fix it reverted, so one finding's run never proves another's approval.
    expect(revertedJobs(sim.jobs).map((j) => (j.input as { commands: Array<{ argv: string[] }> }).commands[0]!.argv.slice(0, 4))).toEqual([
      ["sh", "-c", '"$@"', "graphloom-pin-F1"],
      ["sh", "-c", '"$@"', "graphloom-pin-F2"],
    ]);
    expect(sim.ledger.findings.map((f) => f.reproduction?.test)).toEqual([A2, B2]);
  });

  it("asks again for patches that do not apply, then stops for the operator", () => {
    const record = { ...RECORD, pinReverts: [{ finding: "I1", patch: `${SCHEDULER_REVERT}# one\n` }, { finding: "I2", patch: `${SCHEDULER_REVERT}# two\n` }] };
    const sim = simulate(
      scenario([{ output: RECORD, files: ported }, { output: RECORD }, { output: RECORD }, { output: record }], {
        pinApprovals: [{ decision: "approve", inputs: { finding: "I1,I2" } }],
        revertFails: () => true,
      }),
    );
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "regression test pin needs the operator" } });
    const last = pinStops(sim).at(-1)!;
    expect(last).toContain("is not proven after 2 implementer run(s): I1: its revert patch does not apply (in reverse) to the change: error: patch failed; I2: its revert patch does not apply");
    expect(last).toContain("--input finding=I1,I2 ");
    // Each patch is tried once per implementer run, not again and again.
    expect(revertedJobs(sim.jobs)).toHaveLength(4);
  });

  it("takes the change's version as the implementer writes it after the approval, not a version observed before it", () => {
    // The live case: the implementer, told to keep the pins, put the pinned bytes back and said it was blocked; the
    // approval must not take those bytes (the version last observed before it), but the version the implementer then
    // writes, which is the ported one the run had already observed on an earlier change.
    const blocked: DecisionRecord = { ...RECORD, status: "blocked", summary: `Blocked: ${A.path} and ${B.path} as pinned do not build on the base.` };
    const sim = simulate(
      scenario([{ output: RECORD, files: ported }, { output: blocked, files: { [A.path]: A.content, [B.path]: B.content } }, { output: reverts("I1"), files: ported }, { output: RECORD }, { output: reverts("I1", "I2") }], {
        pinApprovals: [{ decision: "approve", inputs: { finding: "I1" } }, { decision: "approve", inputs: { finding: "I2" } }],
      }),
    );
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const [first, second] = pinStops(sim);
    expect(first).toContain("the implementer cannot keep the pinned regression test(s)");
    expect(second).toContain("--input finding=I2 ");
    expect(assignmentOf(works(sim)[3]!)).toContain(`The operator (maintainer) approved replacing the pinned regression test(s) I1 (${A.path}) with your version.`);
    expect(sim.ledger.findings.map((f) => f.reproduction?.test)).toEqual([A2, B2]);
  });

  it("refuses an approved version that does not fail with the fix reverted, saying why, and keeps the pinned bytes", () => {
    const sim = simulate(
      scenario([{ output: RECORD, files: ported }, { output: RECORD }, { output: RECORD }, { output: reverts("I1") }], {
        pinApprovals: [{ decision: "approve", inputs: { finding: "I1" } }],
        findingTests: { [A.name]: { reverted: "pass" } },
      }),
    );
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "regression test pin needs the operator" } });
    const last = pinStops(sim).at(-1)!;
    expect(last).toContain("the operator's approval of the change's version of I1 is not proven after 2 implementer run(s)");
    expect(last).toContain(`I1: regression test ${A.name}`);
    expect(last).toContain("was to fail by assertion on the change with I1's fix reverted, but its run reports passed");
    expect(last).toContain("--input finding=I1 ");
    expect(assignmentOf(works(sim).at(-1)!)).toContain("was to fail by assertion on the change with I1's fix reverted, but its run reports passed");
    expect(sim.ledger.findings[0]!.reproduction).toMatchObject({ test: A, pending: { refused: { why: expect.stringContaining("reports passed") } } });
  });

  it("holds an approved version to passing on the change", () => {
    // Proven without the fix, the pin moves; failing on the change, it is a failing regression test like any other.
    expect(() =>
      simulate(
        scenario([{ output: RECORD, files: ported }, { output: RECORD }, { output: RECORD }, { output: reverts("I1", "I2") }], {
          pinApprovals: [{ decision: "approve", inputs: { finding: "I1,I2" } }],
          findingTests: { [A.name]: { green: "fail" } },
        }),
      ),
    ).toThrow(new RegExp(`I1's regression test \`${A.name}\` in \`${A.path}\`: regression test ${A.name} \\(${A.path}\\) was to pass on the change, but its run reports failed`));
  });

  it("refuses a revert patch that touches a test file", () => {
    const touching = `diff --git a/${A.path} b/${A.path}\n--- a/${A.path}\n+++ b/${A.path}\n@@ -1 +1 @@\n-x\n+y\n`;
    const sim = simulate(
      scenario([{ output: RECORD, files: ported }, { output: RECORD }, { output: RECORD }, { output: { ...RECORD, pinReverts: [{ finding: "I1", patch: touching }] } }], {
        pinApprovals: [{ decision: "approve", inputs: { finding: "I1" } }],
      }),
    );
    expect(pinStops(sim).at(-1)).toContain(`the revert patch for I1 touches test file(s) ${A.path}; it must undo only the fix in production code`);
  });
});

describe("regression runners selected per test", () => {
  const WRAPPER = ["sh", "-c", 'start-db; "$@"; rc=$?; stop-db; exit $rc', "it"];
  /** A Go repository with a ui/ Vitest package: UI tests under ui/ run with vitest, TestIT* Go tests through the database wrapper, other Go tests plainly. */
  const MULTI = {
    ...(BANYANDB as Record<string, unknown>),
    testPaths: { ...((BANYANDB as { testPaths: object }).testPaths), suffixes: ["_test.go", ".test.ts"] },
    regression: {
      timeoutMs: 1_800_000,
      runners: [
        { runner: "vitest", paths: ["ui/**/*.test.ts"], convention: "UI behaviour is tested with Vitest beside the component, in ui/src." },
        { runner: "go-test", paths: ["**/*_test.go"], names: "^TestIT", wrapper: WRAPPER, convention: "Integration tests are TestIT* functions; they read the database address from DB_URL." },
        { runner: "go-test", paths: ["**/*_test.go"] },
      ],
    },
  };
  const MULTI_PROFILE = parseProfile(MULTI);
  const IT_RECORD: DecisionRecord = { ...RECORD, test: { ...RECORD.test!, name: "TestITStatus" } };
  const UI_TEST = {
    path: "ui/src/receipt.test.ts",
    name: "receipt page keeps polling until the receipt link shows",
    content: 'import { expect, it } from "vitest";\nit("receipt page keeps polling until the receipt link shows", () => { expect(false).toBe(true); });\n',
  };
  const BEHAVIORAL = verdict("F1", "confirmed", { behavioral: true });
  const FIX_AGAIN = `${FIXED}// tells running apart at the limit\n`;
  const commandsOf = (job: JobSpec) => (job.input as { commands?: Array<{ id: string; argv: string[] }> }).commands ?? [];
  const runsOf = (jobs: JobSpec[], id: string) => jobs.filter((j) => commandsOf(j).some((c) => c.id === id));
  const argvOf = (job: JobSpec, id: string) => commandsOf(job).find((c) => c.id === id)!.argv;
  const scenario = (extra: { reproduction: object; fixes: Reply[]; arbiter?: ArbiterResult } & Partial<Scenario>): Scenario => {
    const { reproduction, fixes, arbiter, ...rest } = extra;
    return {
      profile: MULTI,
      results: {
        "decision-record-v2": [{ output: IT_RECORD }, { output: IT_RECORD, files: { [SCHEDULER]: FIXED, [SCHEDULER_TEST]: TEST_FILE, "CHANGES.md": CHANGES } }, ...fixes],
        "code-review-v3": [{ output: pass([FINDING]) }, { output: pass([], [["F1", "still_present"]]) }, { output: pass([], [["I1", "resolved"]]) }],
        "finding-verification-v2": [{ output: { verdicts: [BEHAVIORAL] } }],
        "finding-reproduction-v1": [{ output: reproduction }],
        "design-ruling-v1": [{ output: arbiter ?? ruling() }],
        // The runners declare conventions, so an independent check reads each proof test first.
        "proof-rules-v1": [{ output: { tests: (arbiter?.proofTests ?? []).map((t) => ({ path: t.path, complies: true, rule: "", why: "it follows the rules" })) } }],
      },
      ...rest,
    };
  };

  it("runs RED and GREEN of a TestIT test through the wrapper and a UI finding's regression test with vitest, in one run", () => {
    const sim = simulate(
      scenario({
        reproduction: { reproductions: [{ finding: "I1", outcome: "reproduced", test: UI_TEST, attempt: "The receipt page stops polling.", observed: "AssertionError" }] },
        fixes: [{ output: IT_RECORD, files: { [UI_TEST.path]: UI_TEST.content, [SCHEDULER]: FIX_AGAIN } }],
      }),
    );
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const goArgv = [...WRAPPER, ...regressionArgv({ package: "./pkg/timestamp", name: "TestITStatus" })];
    expect(MULTI_PROFILE.runner.argv(IT_RECORD.test!)).toEqual(goArgv);
    // RED in the base checkout and GREEN in the candidate checkout, both through the wrapper.
    const regressions = runsOf(sim.jobs, "regression");
    expect(regressions.map((j) => (j.checkout as { from: string }).from)).toContain("base");
    expect(regressions.map((j) => (j.checkout as { from: string }).from)).toContain("candidate");
    for (const j of regressions) expect(argvOf(j, "regression")).toEqual(goArgv);
    // The UI finding's regression test: vitest on its file, no wrapper, on the reviewed change and then on the fix.
    const findingTests = runsOf(sim.jobs, "finding-test");
    expect(findingTests).toHaveLength(2);
    for (const j of findingTests) expect(argvOf(j, "finding-test")).toEqual(vitestArgv({ package: UI_TEST.path, name: UI_TEST.name }));
    expect(sim.ledger.findings[0]).toMatchObject({ state: "fixed", behavioral: true, reproduction: { by: "implementer", test: UI_TEST } });
    // The agents that write tests are told every runner and how a test selects it.
    const planner = sim.jobs.find((j) => j.resultSchema === "decision-record-v2")!;
    const repro = sim.jobs.find((j) => j.resultSchema === "finding-reproduction-v1")!;
    for (const job of [planner, repro]) {
      expect(assignmentOf(job)).toContain("with the first runner in this order whose selection matches the test's file and its name");
      expect(assignmentOf(job)).toContain("1. vitest for tests in files matching `ui/**/*.test.ts`. UI behaviour is tested with Vitest beside the component, in ui/src.");
      expect(assignmentOf(job)).toContain("2. go-test for tests in files matching `**/*_test.go` and named to match `^TestIT`, run through the repository's wrapper");
      expect(assignmentOf(job)).toContain("3. go-test for tests in files matching `**/*_test.go`. For this runner, package is the Go package");
    }
    expect(assignmentOf(planner)).toContain("- test: the regression test to add. Write it as the kind of test that shows the behaviour, under the runner that selects it");
  });

  it("runs the arbiter's UI proof test with vitest and pins it as the finding's regression test", () => {
    const PROOF = { ...UI_TEST, path: "ui/src/receipt-proof.test.ts", expect: "fail" as const, shows: "The page stops polling before the receipt link shows." };
    const sim = simulate(
      scenario({
        reproduction: { reproductions: [{ finding: "I1", outcome: "reproduced", test: { path: "pkg/timestamp/try_test.go", name: "TestTry", content: "package timestamp\n" }, attempt: "tried", observed: "it passes" }] },
        fixes: [{ output: IT_RECORD }, { output: IT_RECORD, files: { [PROOF.path]: PROOF.content, [SCHEDULER]: FIX_AGAIN } }],
        arbiter: ruling({ ruling: "review-stands", proofTests: [PROOF] }),
        findingTests: { TestTry: { red: "pass" } },
        proofs: { [PROOF.name]: "fail" },
        supervisor: [enter, back, leaveTo("fix"), back],
      }),
    );
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    // The Go reproduction ran plainly (not TestIT), the proof test with vitest.
    expect(argvOf(runsOf(sim.jobs, "finding-test")[0]!, "finding-test")).toEqual(regressionArgv({ package: "./pkg/timestamp", name: "TestTry" }));
    expect(argvOf(runsOf(sim.jobs, "proof-test")[0]!, "proof-test")).toEqual(vitestArgv({ package: PROOF.path, name: PROOF.name }));
    expect(assignmentOf(arbiterJobs(sim.jobs)[0]!)).toContain("1. vitest for tests in files matching `ui/**/*.test.ts`");
    expect(sim.ledger.findings[0]).toMatchObject({ state: "fixed", ruling: "R1", reproduction: { by: "R1", test: { path: PROOF.path, name: PROOF.name } } });
    // Its green run on the fix is vitest's too.
    expect(argvOf(runsOf(sim.jobs, "finding-test").at(-1)!, "finding-test")).toEqual(vitestArgv({ package: PROOF.path, name: PROOF.name }));
  });

  it("does not run a reproduction no runner selects: it counts as not reproduced, saying so, and goes to the arbiter", () => {
    const stray = { path: "web/src/receipt.test.ts", name: "receipt polls", content: "it('receipt polls', () => {});\n" };
    const sim = simulate(
      scenario({
        reproduction: { reproductions: [{ finding: "I1", outcome: "reproduced", test: stray, attempt: "tried", observed: "fails" }] },
        fixes: [{ output: IT_RECORD }],
        supervisor: [enter, back, leaveTo("review"), back],
      }),
    );
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(runsOf(sim.jobs, "finding-test")).toEqual([]);
    const said = [sim.supervised[0]!.reason, assignmentOf(arbiterJobs(sim.jobs)[0]!)].join("\n");
    expect(said).toContain('test "receipt polls" (web/src/receipt.test.ts) matches no regression runner of the profile, so it cannot be run: runner 1 (vitest, tests in files matching `ui/**/*.test.ts`)');
  });
});

describe("generated tests are linted before they are pinned (0.50.0)", () => {
  // The live case: a test pinned with the comment word "cancelled", which the repository's spelling linter refuses.
  const LINT = [{ paths: ["**/*_test.go"], argv: ["golangci-lint", "run", "--fix", "./{dir}"] }];
  const LINTED = { ...(BANYANDB as object), lint: LINT, lintConfig: [".golangci.yml"] };
  const file = "pkg/timestamp/status_running_test.go";
  const source = (comment: string) => `package timestamp\n\nimport "testing"\n\n// ${comment}\nfunc TestStatusRunningAtLimit(t *testing.T) {\n\tif Status(generatedLimit, true) != "running" {\n\t\tt.Fatal("wrong")\n\t}\n}\n`;
  const BAD = source("The action is cancelled at the limit.");
  const GOOD = source("The action is canceled at the limit.");
  const answer = (content: string, finding = "I1") => ({ output: { reproductions: [{ finding, outcome: "reproduced", test: { path: file, name: "TestStatusRunningAtLimit", content }, attempt: "shown", observed: "--- FAIL" }] } });
  const FIX_AGAIN = `${FIXED}// tells running apart at the limit\n`;
  const misspell = (text: string) => (text.includes("cancelled") ? { exitCode: 1, output: `${file}:5:19: \`cancelled\` is a misspelling of \`canceled\` (misspell)` } : {});
  const scenario = (reproductions: Reply[], fixes: Reply[], extra: Partial<Scenario> = {}): Scenario => ({
    profile: LINTED,
    lint: misspell,
    results: {
      "decision-record-v2": [...PLAN_AND_FIX(), ...fixes],
      "code-review-v3": [{ output: pass([FINDING]) }, { output: pass([], [["F1", "still_present"]]) }, { output: pass([], [["I1", "resolved"]]) }],
      "finding-verification-v2": [{ output: { verdicts: [verdict("F1", "confirmed", { behavioral: true, pinnedTest: "" })] } }],
      "finding-reproduction-v1": reproductions,
    },
    ...extra,
  });
  const ids = (j: JobSpec) => ((j.input as { commands?: Array<{ id: string }> }).commands ?? []).map((c) => c.id);
  const lintJobs = (jobs: JobSpec[]) => jobs.filter((j) => ids(j)[0] === "pin-format-lint-write");
  const redJobs = (jobs: JobSpec[]) => jobs.filter((j) => j.stageId === "fix" && j.checkout !== undefined && "write" in j.checkout);
  const verifies = (jobs: JobSpec[]) => jobs.filter((j) => j.resultSchema === "finding-reproduction-v1");
  const works = (jobs: JobSpec[]) => jobs.filter((j) => j.purpose === "work");

  it("checks the lint and lintConfig fields and tells every author of a test about the linter", () => {
    const p = parseProfile(LINTED);
    expect(lintersFor(p, file)).toHaveLength(1);
    expect(lintersFor(p, SCHEDULER)).toEqual([]);
    expect(testingGuidance(p).join("\n")).toContain("- Linting: every test passes the repository's linter (`golangci-lint run --fix ./{dir}` for **/*_test.go)");
    const bad = (over: object) => () => parseProfile({ ...(BANYANDB as object), ...over });
    expect(bad({ lint: [] })).toThrow(/lint must list 1 to 16 linters/);
    expect(bad({ lint: [{ paths: ["*.go"], argv: ["golangci-lint", "run"] }] })).toThrow(/lint\[0\]\.argv must name what to lint as \{file\}/);
    expect(bad({ lint: [{ ...LINT[0], findingsExit: [0] }] })).toThrow(/findingsExit must list exit codes from 1 to 125/);
    expect(bad({ lint: [{ ...LINT[0], exit: [1] }] })).toThrow(/lint\[0\]\.exit is not a linter field/);
    expect(bad({ lintConfig: [] })).toThrow(/lintConfig must list/);
    expect(bad({ lintConfig: ["../.golangci.yml"] })).toThrow(/lintConfig must list/);
  });

  it("takes the linter's own fixes before the test runs, so the pinned bytes are the proven ones", () => {
    const sim = simulate(scenario([answer(BAD)], [{ output: RECORD, files: { [file]: GOOD, [SCHEDULER]: FIX_AGAIN } }], { lint: (text) => ({ text: text.replace("cancelled", "canceled") }) }));
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(lintJobs(sim.jobs)).toHaveLength(1);
    expect(lintJobs(sim.jobs)[0]).toMatchObject({ stageId: "fix", kind: "command", readOnly: true, checkout: { from: "candidate" }, input: { continueOnFailure: true } });
    expect((lintJobs(sim.jobs)[0]!.input as { commands: Array<{ argv: string[] }> }).commands[1]!.argv).toEqual(["golangci-lint", "run", "--fix", "./pkg/timestamp"]);
    expect(redJobs(sim.jobs).map((j) => j.checkout)).toEqual([{ from: "candidate", write: [{ path: file, content: GOOD }] }]);
    expect(sim.ledger.findings[0]).toMatchObject({ state: "fixed", reproduction: { test: { content: GOOD }, prepared: true } });
    // The pinned file differs from the one the implementer returned, so it is handed the file.
    expect(assignmentOf(works(sim.jobs).at(-1)!)).toContain("as the repository's formatter and linter left it");
    expect(assignmentOf(works(sim.jobs).at(-1)!)).toContain("The action is canceled at the limit.");
  });

  it("returns a test the linter still refuses to its author, with the output, before anything is run or pinned", () => {
    const sim = simulate(scenario([answer(BAD), answer(GOOD)], [{ output: RECORD, files: { [file]: GOOD, [SCHEDULER]: FIX_AGAIN } }]));
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(verifies(sim.jobs)).toHaveLength(2);
    expect(assignmentOf(verifies(sim.jobs)[1]!)).toContain("I1's test was not run or pinned: the repository's linter `golangci-lint run --fix ./pkg/timestamp` reports findings");
    expect(assignmentOf(verifies(sim.jobs)[1]!)).toContain("`cancelled` is a misspelling of `canceled`");
    expect(redJobs(sim.jobs)).toHaveLength(1);
    expect(sim.ledger.findings[0]).toMatchObject({ state: "fixed", reproduction: { test: { content: GOOD } } });
  });

  it("lints every test of a round before any of them enters a batch", () => {
    const OTHER = { ...FINDING, start_line: 3, end_line: 3, content: "Status reports ok for a negative elapsed time.", distinct: true };
    const second = { path: "pkg/timestamp/negative_test.go", name: "TestNegative", content: BAD.replace("TestStatusRunningAtLimit", "TestNegative") };
    const first = answer(BAD).output.reproductions[0]!;
    const fixed = (text: string) => text.replace("cancelled", "canceled");
    const base = scenario([{ output: { reproductions: [first, { ...first, finding: "I2", test: second }] } }], [{ output: RECORD, files: { [file]: GOOD, [second.path]: fixed(second.content), [SCHEDULER]: FIX_AGAIN } }], { lint: (text) => ({ text: fixed(text) }) });
    base.results["code-review-v3"] = [pass([FINDING, OTHER]), pass([], [["F1", "still_present"], ["F2", "still_present"]]), pass([], [["I1", "resolved"], ["I2", "resolved"]])].map((output) => ({ output }));
    base.results["finding-verification-v2"] = [{ output: { verdicts: ["F1", "F2"].map((f) => verdict(f, "confirmed", { behavioral: true, pinnedTest: "" })) } }];
    const sim = simulate(base);
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const red = redJobs(sim.jobs);
    expect(red.map((j) => j.checkout)).toEqual([{ from: "candidate", write: [{ path: file, content: GOOD }, { path: second.path, content: fixed(second.content) }] }]);
    expect(lintJobs(sim.jobs)).toHaveLength(2);
    expect(Math.max(...lintJobs(sim.jobs).map((j) => sim.jobs.indexOf(j)))).toBeLessThan(sim.jobs.indexOf(red[0]!));
  });

  it("stays within the reproduction limit, then hands the linter's output to the supervisor", () => {
    expect(() => simulate(scenario([answer(BAD)], []))).toThrow(/no usable test-first reproduction for I1 after 2 reproduction job\(s\).*is a misspelling of/s);
  });

  it("does not take a linter that could not judge the file for a finding", () => {
    const cases: Array<ReturnType<NonNullable<Scenario["lint"]>>> = [
      { exitCode: 3, output: `${file}: can't load config: unsupported version` },
      { exitCode: 127, output: "golangci-lint: not found" },
      { exitCode: 1, spawnError: "ENOENT" },
      // Findings, but in another file: they were there before this test.
      { exitCode: 1, output: "pkg/timestamp/old_test.go:3: `teh` is a misspelling of `the` (misspell)" },
    ];
    for (const result of cases) {
      const sim = simulate(scenario([answer(BAD)], [{ output: RECORD, files: { [file]: BAD, [SCHEDULER]: FIX_AGAIN } }], { lint: () => result }));
      expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      expect(verifies(sim.jobs)).toHaveLength(1);
      expect(sim.ledger.findings[0]!.reproduction).toMatchObject({ test: { content: BAD }, unlinted: expect.stringContaining("golangci-lint run --fix ./pkg/timestamp") });
      expect(assignmentOf(works(sim.jobs).at(-1)!)).toContain("The repository's linter did not judge the file before it was pinned");
    }
  });

  it("reads the exit codes the profile lists as findings", () => {
    const sim = simulate(scenario([answer(BAD), answer(GOOD)], [{ output: RECORD, files: { [file]: GOOD, [SCHEDULER]: FIX_AGAIN } }], { profile: { ...LINTED, lint: [{ ...LINT[0], argv: ["misspell", "-error", "{file}"], findingsExit: [2] }] }, lint: (text) => ({ ...misspell(text), ...(text.includes("cancelled") ? { exitCode: 2 } : {}) }) }));
    expect(verifies(sim.jobs)).toHaveLength(2);
    expect((lintJobs(sim.jobs)[0]!.input as { commands: Array<{ argv: string[] }> }).commands[1]!.argv).toEqual(["misspell", "-error", file]);
  });

  it("formats before and after the linters with the profile's formatter", () => {
    const sim = simulate(scenario([answer(GOOD)], [{ output: RECORD, files: { [file]: GOOD, [SCHEDULER]: FIX_AGAIN } }], { profile: { ...LINTED, format: [{ paths: ["**/*.go"], argv: ["gofmt", "-w", "{file}"] }] } }));
    expect(ids(lintJobs(sim.jobs)[0]!)).toEqual(["pin-format-lint-write", "pin-format-lint-before-1", "pin-format-lint-1", "pin-format-lint-after-1", "pin-format-lint-read"]);
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
  });

  it("runs no linter and no formatter without the settings, as before", () => {
    const sim = simulate(scenario([answer(BAD)], [{ output: RECORD, files: { [file]: BAD, [SCHEDULER]: FIX_AGAIN } }], { profile: BANYANDB }));
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(sim.jobs.filter((j) => ids(j)[0]?.startsWith("pin-format"))).toEqual([]);
    expect(sim.ledger.findings[0]!.reproduction).toMatchObject({ test: { content: BAD } });
  });

  it("keeps a pin made before 0.50.0, whose test ran as it was returned", () => {
    const raw = simulate(scenario([answer(BAD)], [{ output: RECORD, files: { [file]: BAD, [SCHEDULER]: FIX_AGAIN } }], { profile: BANYANDB }));
    const ledger = findingLedger(raw.evidence, { receipts: raw.receipts, profile: parseProfile({ ...LINTED, format: [{ paths: ["**/*.go"], argv: ["gofmt", "-w", "{file}"] }] }) });
    expect(ledger.findings[0]!.reproduction).toMatchObject({ test: { content: BAD }, by: "implementer" });
    expect(ledger.findings[0]!.claim).toBeUndefined();
  });

  it("returns an arbiter's proof test with lint findings to the arbiter", () => {
    const proof = { path: "pkg/timestamp/arbiter_running_test.go", name: "TestArbiterRunning", content: "package timestamp\n\n// cancelled\n", expect: "fail" as const, shows: "Status at the limit while running is wrong." };
    const clean = { ...proof, content: "package timestamp\n\n// canceled\n" };
    const base = scenario([{ output: { reproductions: [{ finding: "I1", outcome: "cannot-reproduce", test: { path: "", name: "", content: "" }, attempt: "tried", observed: "passes" }] } }], [{ output: RECORD }, { output: RECORD, files: { [proof.path]: clean.content, [SCHEDULER]: FIX_AGAIN } }]);
    base.results["design-ruling-v1"] = [{ output: ruling({ ruling: "review-stands", proofTests: [proof] }) }, { output: ruling({ ruling: "review-stands", proofTests: [clean] }) }];
    const sim = simulate({
      ...base,
      lint: (text) => (text.includes("cancelled") ? { exitCode: 1, output: `${proof.path}:3: cancelled is a misspelling` } : {}),
      proofs: { [proof.name]: "fail" },
      supervisor: [enter, back, leaveTo("fix"), back],
    });
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(assignmentOf(arbiterJobs(sim.jobs)[1]!)).toContain("must pass the repository's linter before it can be pinned");
    expect(sim.ledger.findings[0]!.reproduction).toMatchObject({ by: "R1", test: { content: clean.content } });
  });

  it("refuses an edit of the linters' configuration, scope exception or not, and says to report blocked with the pinned file", () => {
    // The implementer grants itself the exception, as it did in the live run; the next pass undoes the edit.
    const excused = { ...RECORD, scopeExceptions: [{ path: ".golangci.yml", reason: "the pinned test spells cancelled" }] };
    const sim = simulate(
      scenario(
        [answer(BAD)],
        [
          { output: excused, files: { [file]: BAD, [SCHEDULER]: FIX_AGAIN, ".golangci.yml": "exclude: cancelled\n" } },
          { output: { ...RECORD, status: "blocked", summary: `The linter refuses ${file} as pinned.` }, files: { ".golangci.yml": "linters: all\n" } },
        ],
        // The profile protects the file too, so the exception is one the decision record may name.
        { lint: () => ({ exitCode: 3 }), profile: { ...LINTED, protectedPaths: [...PROFILE.protectedPaths, ".golangci.yml"] } },
      ),
    );
    const told = assignmentOf(works(sim.jobs)[2]!);
    expect(told).toContain("the change edits .golangci.yml, which configures the repository's linters. Undo that edit");
    expect(told).toContain("leave the pinned file as it is, return status blocked and name the pinned test's file");
    expect(told).toContain(`the pinned regression tests are ${file} (I1)`);
    // The implementer then reports blocked, and the operator decides about the test.
    expect(sim.decision.action).toMatchObject({ type: "stop", stop: { reason: "regression test pin needs the operator" } });
    // The assignment said so from the start.
    expect(assignmentOf(works(sim.jobs)[0]!)).toContain("- Do not change .golangci.yml: it configures the repository's linters, and a scope exception does not open it.");
  });

  it("takes an edit of the linters' configuration only after the operator's answer allows that file", () => {
    const edited = { ".golangci.yml": "linters: more\n" };
    const run = (text: string) =>
      simulate({
        profile: LINTED,
        results: {
          "decision-record-v2": [{ output: RECORD }, { output: { ...RECORD, status: "blocked", summary: "The issue asks for a new linter.", draftComment: "May I edit .golangci.yml, as the issue asks?" } }, { output: RECORD, files: { [SCHEDULER]: FIXED, [SCHEDULER_TEST]: TEST_FILE, "CHANGES.md": CHANGES, ...edited } }],
          "code-review-v3": [{ output: pass() }],
        },
        answers: [text],
      });
    expect(run("Yes, the issue asks for it.\nallowEdit: .golangci.yml").decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    // Prose that permits it, or a line for another file, does not.
    for (const text of ["Yes, edit .golangci.yml as you like.", "allowEdit: .golangci.yaml"]) expect(() => run(text)).toThrow(/edits \.golangci\.yml, which configures the repository's linters/);
  });
});

describe("a confirmed finding that must change a pinned test (0.50.0)", () => {
  // The live case: I1's pinned test requires at least three injected panics; a later finding, confirmed and upheld by a
  // ruling, asks to drop that count, which only a change of the pinned file can do.
  const PIN = { path: "pkg/timestamp/panics_test.go", name: "TestInjectedPanics", content: 'package timestamp\n\nimport "testing"\n\nfunc TestInjectedPanics(t *testing.T) {\n\tif injected() < 3 {\n\t\tt.Fatal("fewer than three")\n\t}\n}\n' };
  const REVISED = PIN.content.replace("injected() < 3", "injected() < 1");
  const COUNT = { path: PIN.path, start_line: 6, end_line: 8, category: "test", severity: "high", content: "The test requires three injected panics, which the design does not promise.", evidence: "A run with two fails.", distinct: true };
  const IN_PIN = [{ path: PIN.path, line: 6, text: "if injected() < 3 {" }];
  const IN_CODE = [{ path: SCHEDULER, line: 5, text: "if running {" }];
  const FIX_AGAIN = `${FIXED}// tells running apart at the limit\n`;
  const demanding = (extra: Record<string, unknown> = {}) => verdict("F2", "confirmed", { behavioral: false, quotes: IN_PIN, pinnedTest: PIN.path, ...extra });
  const revert = { ...RECORD, pinReverts: [{ finding: "I1", patch: SCHEDULER_REVERT }] };
  const KEPT = { [PIN.path]: PIN.content, [SCHEDULER]: FIX_AGAIN };
  /** F1 is fixed with its pinned test; the next round raises F2 in `comment`, judged by `second`; `fixes` answer it. */
  const scenario = (fixes: Reply[], extra: { second?: object; comment?: object; last?: object[] } & Partial<Scenario> = {}): Scenario => {
    const { second = demanding(), comment = COUNT, last = [pass([], [["I2", "resolved"]])], ...rest } = extra;
    return {
      results: {
        "decision-record-v2": [...PLAN_AND_FIX(), { output: RECORD, files: KEPT }, ...fixes],
        "code-review-v3": [pass([FINDING]), pass([], [["F1", "still_present"]]), pass([comment], [["I1", "resolved"]]), pass([], [["F2", "still_present"]]), ...last].map((output) => ({ output })),
        "finding-verification-v2": [{ output: { verdicts: [verdict("F1", "confirmed", { behavioral: true, pinnedTest: "" })] } }, { output: { verdicts: [second] } }],
        "finding-reproduction-v1": [{ output: { reproductions: [{ finding: "I1", outcome: "reproduced", test: PIN, attempt: "shown", observed: "--- FAIL" }] } }],
      },
      resumeCommand: "graphloom hub resume s-1",
      ...rest,
    };
  };
  type Sim = ReturnType<typeof simulate>;
  const pinStops = (sim: Sim) => sim.decisions.flatMap((d) => (d.action.type === "stop" && d.action.stop.reason === "regression test pin needs the operator" ? [d.action.stop.blocker ?? ""] : []));
  const works = (sim: Sim) => sim.jobs.filter((j) => j.purpose === "work");
  const reverted = (sim: Sim) => sim.jobs.filter((j) => j.checkout !== undefined && "revertPatch" in j.checkout);
  const DONE = { type: "stop", stop: { reason: "complete" } };
  const WAITS = { type: "stop", stop: { reason: "regression test pin needs the operator" } };

  it("asks the operator before the implementer is sent round, naming the finding and the pin", () => {
    const sim = simulate(scenario([]));
    expect(sim.decision.action).toMatchObject(WAITS);
    // The plan's implementation and I1's fix: no round was spent on I2.
    expect(works(sim)).toHaveLength(2);
    const [blocker] = pinStops(sim);
    expect(blocker).toContain(`Conflict: I2 (${PIN.path}:6, confirmed by the verifier) needs a change to I1's ${PIN.path}: The test requires three injected panics`);
    expect(blocker).toContain('graphloom hub resume s-1 --approve regression-test --input finding=I1 --input note="…"');
    expect(blocker).toContain('I2 is then left open and listed in the pull request: graphloom hub resume s-1 --decline regression-test --reason "…"');
    // The verifier was told which files are pinned.
    const asked = sim.jobs.filter((j) => j.resultSchema === "finding-verification-v2").map(assignmentOf);
    expect(asked[0]).toContain("No regression test is pinned in this run");
    expect(asked[1]).toContain(`- ${PIN.path} (pinned for F1)`);
  });

  it("after the approval proves the revised test without the fix and on the change, then moves the pin", () => {
    const sim = simulate(scenario([{ output: revert, files: { [PIN.path]: REVISED } }], { pinApprovals: [{ decision: "approve", inputs: { finding: "I1", note: "one is enough" } }] }));
    expect(sim.decision.action).toMatchObject(DONE);
    expect(pinStops(sim)).toHaveLength(1);
    expect(works(sim)).toHaveLength(3);
    const told = assignmentOf(works(sim)[2]!);
    expect(told).toContain(`The operator (maintainer) approved replacing the pinned regression test(s) I1 (${PIN.path}) with your version: one is enough`);
    expect(told).toContain('Add "pinReverts" to your decision record');
    expect(reverted(sim)).toHaveLength(1);
    expect(sim.ledger.findings.map((f) => f.state)).toEqual(["fixed", "fixed"]);
    expect(sim.ledger.findings[0]!.reproduction).toMatchObject({ test: { content: REVISED }, approved: { operator: "maintainer", red: expect.any(String) } });
  });

  it("does not move the pin when the revised test passes without the fix, or fails on the change", () => {
    const again = simulate(scenario([{ output: revert, files: { [PIN.path]: REVISED } }], { pinApprovals: [{ decision: "approve", inputs: { finding: "I1" } }], findingTests: { [PIN.name]: { reverted: "pass" } } }));
    expect(again.decision.action).toMatchObject(WAITS);
    expect(pinStops(again).at(-1)).toContain("was to fail by assertion on the change with I1's fix reverted, but its run reports passed");
    expect(again.ledger.findings[0]!.reproduction).toMatchObject({ test: { content: PIN.content } });
  });

  it("leaves the finding open on a decline: no further question, no round, and the pull request lists it", () => {
    const sim = simulate(scenario([{ output: RECORD }], { pinApprovals: [{ decision: "decline", reason: "three is the contract" }], last: [pass()] }));
    expect(sim.decision.action).toMatchObject(DONE);
    expect(pinStops(sim)).toHaveLength(1);
    expect(works(sim)).toHaveLength(3);
    const told = assignmentOf(works(sim)[2]!);
    expect(told).toContain(`keeps the pinned regression test(s) I1 (${PIN.path}) as pinned: three is the contract`);
    expect(told).toContain("I2 would change a pinned test, so the operator leaves it open");
    expect(told).toContain("without changing code");
    expect(sim.ledger.findings.map((f) => f.state)).toEqual(["fixed", "deferred"]);
    expect(sim.files[PIN.path]).toBe(PIN.content);
    expect(sim.body).toContain("Should the pinned regression test of I1");
    expect(sim.body).toContain("The operator: three is the contract");
  });

  it("names the ruling that upholds the finding, and asks after it", () => {
    const disputed = demanding({ designLevel: true, designBasis: "Whether three panics are promised is the issue's design call." });
    const base = scenario([], { second: disputed });
    base.results["code-review-v3"] = [pass([FINDING]), pass([], [["F1", "still_present"]]), pass([COUNT], [["I1", "resolved"]]), pass([], [["F2", "still_present"]])].map((output) => ({ output }));
    base.results["design-ruling-v1"] = [{ output: ruling({ finding: "F2", ruling: "review-stands", code: [{ path: PIN.path, line: 6, quote: "if injected() < 3 {" }] }) }];
    const sim = simulate({ ...base, supervisor: [enter, back, leaveTo("fix"), back] });
    expect(sim.decision.action).toMatchObject(WAITS);
    expect(works(sim)).toHaveLength(2);
    expect(pinStops(sim)[0]).toContain("upheld by design ruling R1");
  });

  it("does not ask for a finding that only cites the pinned test, or whose fix goes elsewhere", () => {
    // Without a question for the operator, a round that confirms as many findings as the last goes to the supervisor.
    const supervisor = [leaveTo("fix"), back];
    const fixes = [{ output: RECORD, files: { [SCHEDULER]: `${FIX_AGAIN}// again\n` } }];
    const cases: Array<{ comment: object; second: object }> = [
      // Production code is wrong; the pinned test is quoted as evidence.
      { comment: { ...COUNT, path: SCHEDULER, start_line: 2, end_line: 2 }, second: demanding({ quotes: [...IN_CODE, ...IN_PIN], pinnedTest: "" }) },
      // It is raised on the pinned file, but what is missing can be added in another one.
      { comment: COUNT, second: demanding({ pinnedTest: "" }) },
      // The verifier names the file, but neither the finding nor a quote is in it.
      { comment: { ...COUNT, path: SCHEDULER, start_line: 2, end_line: 2 }, second: demanding({ quotes: IN_CODE }) },
      // It names a file that is not pinned.
      { comment: COUNT, second: demanding({ pinnedTest: SCHEDULER_TEST }) },
      // A run that pinned the result contract before the field: cited beside other code.
      { comment: COUNT, second: demanding({ quotes: [...IN_CODE, ...IN_PIN], pinnedTest: undefined }) },
      { comment: { ...COUNT, path: SCHEDULER, start_line: 2, end_line: 2 }, second: demanding({ quotes: IN_PIN, pinnedTest: undefined }) },
    ];
    for (const c of cases) {
      const sim = simulate(scenario(fixes, { ...c, supervisor: [...supervisor] }));
      expect(sim.decision.action).toMatchObject(DONE);
      expect(pinStops(sim)).toEqual([]);
      expect(works(sim)).toHaveLength(3);
    }
  });

  it("asks without the field when the finding lies wholly in the pinned file (a run begun before 0.50.0)", () => {
    const sim = simulate(scenario([], { second: demanding({ pinnedTest: undefined }) }));
    expect(sim.decision.action).toMatchObject(WAITS);
    expect(works(sim)).toHaveLength(2);
  });

  it("asks at once when the implementer changed the pinned file for such a finding, instead of having it restored", () => {
    const sim = simulate(scenario([{ output: RECORD, files: { [PIN.path]: REVISED } }, { output: revert }], { second: demanding({ quotes: [...IN_CODE, ...IN_PIN], pinnedTest: undefined }), supervisor: [leaveTo("fix"), back], pinApprovals: [{ decision: "approve", inputs: { finding: "I1" } }] }));
    expect(sim.decision.action).toMatchObject(DONE);
    expect(pinStops(sim)).toHaveLength(1);
    expect(works(sim)).toHaveLength(4);
    expect(works(sim).some((j) => assignmentOf(j).includes("restore the pinned bytes"))).toBe(false);
    expect(sim.ledger.findings[0]!.reproduction!.test.content).toBe(REVISED);
  });

  it("sends back a change of the pinned file the verifier says the finding does not need", () => {
    const sim = simulate(scenario([{ output: RECORD, files: { [PIN.path]: REVISED } }, { output: RECORD, files: { [PIN.path]: PIN.content, [SCHEDULER]: `${FIX_AGAIN}// again\n` } }], { second: demanding({ pinnedTest: "" }), supervisor: [leaveTo("fix"), back] }));
    expect(sim.decision.action).toMatchObject(DONE);
    expect(pinStops(sim)).toEqual([]);
    expect(assignmentOf(works(sim)[3]!)).toContain("restore the pinned bytes");
  });

  it("asks again when the approval names the finding instead of the pin", () => {
    const sim = simulate(scenario([], { pinApprovals: [{ decision: "approve", inputs: { finding: "I2" } }] }));
    expect(sim.decision.action).toMatchObject(WAITS);
    expect(pinStops(sim)).toHaveLength(2);
    expect(pinStops(sim)[1]).toContain("the last approval does not name I1, whose pinned test is in question");
    expect(works(sim)).toHaveLength(2);
  });

  it("leaves the finding open when the operator declines after an approved version was not proven", () => {
    const sim = simulate(
      scenario([{ output: revert, files: { [PIN.path]: REVISED } }, { output: revert }, { output: RECORD, files: { [PIN.path]: PIN.content } }], {
        pinApprovals: [{ decision: "approve", inputs: { finding: "I1" } }, { decision: "decline", reason: "then keep it" }],
        findingTests: { [PIN.name]: { reverted: "pass" } },
        last: [pass()],
      }),
    );
    expect(sim.decision.action).toMatchObject(DONE);
    expect(sim.ledger.findings.map((f) => f.state)).toEqual(["fixed", "deferred"]);
    expect(sim.ledger.findings[0]!.reproduction!.pending).toBeUndefined();
  });
});
