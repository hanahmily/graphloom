// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * issue-fix's rehearsal scenarios (docs/design-graph-rehearsal.md §4.4/§4.5).
 *
 * The go-test scenario, for the banyandb profile, was carried over unchanged
 * from the former banyandb-fix graph, which this profile replaced:
 * recorded verbatim with `graphloom rehearse --record-from` from a real,
 * successful live run (Claude Code planned, implemented and confirmed the
 * fix; Codex reviewed the code in open-code-review's delegation mode), not
 * hand-written — the real models' own replies are the
 * most realistic stand-in data available, and CI rehearses on exactly this,
 * never a hand-authored guess at what a model would say. The real review
 * first hit a transient open-code-review misconfiguration (excluding the new
 * test file by its own default path filter) and recovered on a second pass;
 * that retry is part of the real happy path, not trimmed away.
 *
 * One gap the controller's own evidence model cannot close:
 * `pkg/timestamp/scheduler.go` and `scheduler_test.go`'s bytes, below, are
 * not `--record-from`'s own output. Fix's RED/GREEN requirements validate by
 * running real commands against the real checkout, never by the graph
 * `observe()`-ing the implementer's written files (only `observe()` turns a
 * file's bytes into replayable evidence — packages/controller/src/loop.ts),
 * so the real run never recorded them. Copied by hand, byte for byte, from
 * the live run's own worktree the moment it succeeded — the real bytes an
 * agent actually wrote, not a guess at them.
 */
import type { GraphDecision, GraphRehearsal, RehearsalAnswer, RehearsalExpectation, RehearsalScenario } from "@graphloom/sdk";
import { exampleBenchReport } from "./bench.js";
import { createHash } from "node:crypto";
import { parseProfile, type Profile } from "./profile.js";
import { ARBITRATE_STAGE, COMMAND, DESIGN_RULING_APPROVAL, FIX_STAGE, INTEGRATE_STAGE, REVIEW_STAGE, TRIAGE_STAGE } from "./constants.js";
import { pullsRepository } from "./triage.js";
import { ACCEPTANCE_CONTRACT } from "./delivery-acceptance.js";
import { descriptionOf, ISSUES_FILE, ISSUES_SCHEMA, severityOf, titleOf } from "./issues.js";

const CHANGES_AFTER = "# Changes by Version\n\n## 0.12.0\n\n### Bug Fixes\n\n- Report long-running scheduled actions (e.g. backups) as `running` instead of incorrectly logging them as `timed out`.\n- Older fix.\n\n## 0.11.0\n\n- Old.\n";
const SCHEDULER_FIXED = '// Licensed under the Apache License, Version 2.0.\n\npackage timestamp\n\n// Status reports a scheduled action after it has run for minutes.\nfunc Status(minutes int, running bool) string {\n\tif minutes >= generatedLimit {\n\t\tif running {\n\t\t\treturn "running"\n\t\t}\n\t\treturn "timed out"\n\t}\n\treturn "ok"\n}\n';
const SCHEDULER_TEST = '// Licensed under the Apache License, Version 2.0.\n\npackage timestamp\n\nimport "testing"\n\nfunc TestStatus(t *testing.T) {\n\ttests := []struct {\n\t\tname    string\n\t\tminutes int\n\t\trunning bool\n\t\twant    string\n\t}{\n\t\t{"under limit", generatedLimit - 1, false, "ok"},\n\t\t{"still running at limit", generatedLimit, true, "running"},\n\t\t{"not running at limit", generatedLimit, false, "timed out"},\n\t}\n\tfor _, tt := range tests {\n\t\tt.Run(tt.name, func(t *testing.T) {\n\t\t\tif got := Status(tt.minutes, tt.running); got != tt.want {\n\t\t\t\tt.Errorf("Status(%d, %v) = %q, want %q", tt.minutes, tt.running, got, tt.want)\n\t\t\t}\n\t\t})\n\t}\n}\n';

/** The delivery reader's recorded answer: the one item of the rehearsal's issue is met. */
const ACCEPTANCE_MET = [{ output: { items: [{ requirement: "A running backup is not an error; report it as running.", verdict: "met", evidence: "pkg/timestamp/scheduler.go:9 returns running at the limit", behavioral: true, quotes: [{ path: "pkg/timestamp/scheduler.go", line: 9, text: 'return "running"' }], tests: [{ check: COMMAND.regression, file: "", name: "" }], source: "", sourceQuote: "" }] } }];

const GO_TEST_REHEARSAL: GraphRehearsal = {
  scenarios: {
    happy: {
      results: {
        "decision-record-v2": [
          {
            output: {
              title: 'scheduler: report long-running scheduled actions as "running" instead of "timed out"',
              status: "ready",
              change: 'The scheduler no longer reports a scheduled action as "timed out" merely because it ran past the check interval: an action that has not errored or been cancelled is reported as "running", and "timed out" is kept for an action that actually timed out.',
              summary:
                "BanyanDB's scheduler runs periodic/background actions (the mechanism backing scheduled backups) and polls each action's completion on a fixed check interval. When that interval elapses before the action's goroutine has returned, the monitor currently treats elapsed wall-clock time alone as proof of failure and logs/reports the action as \"timed out\", even though the action has not errored or been cancelled and is simply still executing. Because real backups routinely run past five minutes, every such backup trips this false-positive and gets logged as a timeout while it continues running to completion in the background. The fix is to stop conflating \"still executing past the check interval\" with \"timed out\": when the interval elapses and the action has not returned an error and has not been cancelled, the monitor should classify/log it as \"running\" (matching whatever existing in-progress status vocabulary the scheduler already uses), and reserve \"timed out\" for cases where the action actually returns a timeout/cancellation-class error or an explicit deadline on the action itself expires.",
              productionCaller:
                "The scheduler's action-status monitor/poll loop that runs registered scheduled jobs (the path that backs BanyanDB's scheduled-backup feature) and, once its check interval elapses without the action's completion signal firing, currently emits the \"action timed out\" classification. I could not confirm the exact file in this session (repository search via a dispatched exploration agent had not returned before this plan had to be finalized) — expected to live in a scheduler-oriented package (e.g. something under pkg/ or banyand/backup) rather than inside the backup logic itself, since the issue describes this as a generic scheduler behavior. Must be verified against current main before implementation.",
              decisions: [
                {
                  point: "What status should be reported for a scheduled action that has exceeded the monitor's check interval but has not errored or been cancelled?",
                  tier: "behaviour",
                  options: [
                    'Log/report the action as "running" while it is still executing without error (per the issue and bot comment)',
                    "Raise the fixed check-interval/timeout to a larger constant so backups rarely cross it",
                    "Make the check interval/timeout a configurable setting",
                  ],
                  chosen: 'Classify and log a still-executing, non-errored, non-cancelled action as "running" instead of "timed out" once the check interval elapses.',
                  basis:
                    "Directly stated by the bot comment on the issue: 'A running backup is not an error; report it as running.' This is the conservative reading: it changes only the status label/log line emitted by the monitor loop, not the scheduler's execution, cancellation, retry, or shutdown behavior. Reach: the scheduler's own Stop/shutdown path must still be able to cancel or wait out an in-flight action exactly as before — this change only affects what gets logged while the action is still running, not how Close/Stop interacts with it. If the current code also *acts* on 'timed out' (e.g., cancels the action's context, marks it failed, or triggers a retry) rather than only logging it, those call sites must be found and left untouched for still-running actions, since converting 'timed out' to 'running' here must not also suppress a real failure path for actions that are genuinely cancelled or erroring — this call-site audit could not be completed in this session (see openQuestions) and is a risk if no existing test exercises it. If the action is one that never returns at all (a true hang/deadlock), relabeling the periodic check as 'running' rather than 'timed out' means a hang would now be reported as perpetually 'running' instead of eventually surfacing as an error, unless a separate hard-deadline/cancellation mechanism already exists elsewhere in the scheduler — this is flagged as a follow-up risk rather than blocking the fix, since the issue explicitly asks for the 'running' label for the in-progress case.",
                },
                {
                  point: "Does the periodic poll loop structure change, or only the label it emits when the interval elapses without completion?",
                  tier: "implementation",
                  options: [
                    "Keep the existing periodic poll/check-interval loop and only change what status gets logged/returned when the interval elapses without completion",
                    "Rewrite the monitor to block until completion with no periodic status emission at all",
                  ],
                  chosen: 'Keep the existing poll loop; change only the classification emitted when the interval elapses without completion (and without error/cancellation) from "timed out" to "running".',
                  basis: "Smallest, most reversible change consistent with the existing polling architecture; avoids restructuring how the scheduler awaits action completion or touching its shutdown/cancellation plumbing.",
                },
                {
                  point: 'Should "timed out" remain a possible status at all?',
                  tier: "implementation",
                  options: [
                    "Keep \"timed out\" only for genuine cancellation/deadline-expiry outcomes (the action itself returns a timeout-class error, or an explicit context deadline on the action expires)",
                    'Remove the "timed out" status/log path from the scheduler entirely',
                  ],
                  chosen: 'Keep "timed out" for genuine cancellation/deadline-expiry outcomes only; stop deriving it purely from the periodic check interval elapsing.',
                  basis: "Conservative: preserves the existing status vocabulary and behavior for actions that really are aborted, and changes behavior only for the specific false-positive the issue describes (a successfully-progressing action being mislabeled).",
                },
              ],
              test: {
                package: "the scheduler package containing the action-status monitor backing scheduled backups (exact path not confirmed in this session — likely under pkg/ or banyand/backup; confirm against current main before implementing)",
                name: 'a new test (or, if the package uses a Ginkgo suite, a new spec under its existing TestXxx entrypoint) that schedules/executes an action whose function blocks past the monitor\'s check interval without returning an error, and asserts the monitor\'s reported/logged status is "running" (not "timed out") while the action is still in flight, transitioning to the success status once the action later returns',
                expectedValueSource:
                  "The bot comment on apache/skywalking#14111 ('A running backup is not an error; report it as running.') is the direct source of the expected behavior/status string; cross-check the exact string/constant against whatever existing \"running\"/in-progress status constant the scheduler already defines elsewhere, rather than inventing a new literal, so the test asserts the same value the rest of the codebase uses.",
              },
              openQuestions: [
                "Is the mis-reported \"timed out\" state only emitted to logs, or is it also surfaced through a persisted/queryable status (e.g. a backup-status API, CLI output, or a metrics/property value)? If it is exposed externally, changing the emitted value from \"timed out\" to \"running\" is a product-visible change (new/changed status value) and should be confirmed with maintainers; this plan assumes the conservative log-only interpretation based on the issue's own wording ('log action timed out').",
                "The exact source location of the scheduler's status/timeout check (e.g. under banyand/backup or a shared scheduler package) needs to be confirmed against the current main branch — this session's automated repository search did not complete before the plan had to be finalized, so file/line citations above are hypotheses, not verified facts.",
                "Does the current 'timed out' path only log, or does it also cancel the action's context, mark it failed, or trigger a retry? If it takes action beyond logging, those call sites need to be identified and left intact for genuinely cancelled/erroring actions so this fix doesn't also suppress real failure handling.",
                "Is this scheduler/monitor shared by other periodic actions besides backup (e.g. data lifecycle or stage-migration jobs)? If so, confirm the fix should apply uniformly rather than being backup-specific.",
                "Does any other mechanism already guard against a truly hung (never-returning) action, or does the elapsed-interval check that currently produces 'timed out' serve as the only such safety net? If it's the only one, relabeling it as 'running' makes a genuine hang invisible forever — worth flagging to maintainers even though the issue's explicit ask is to stop mislabeling in-progress work.",
              ],
              followUps: [
                "If other scheduled actions share this monitor loop, verify whether they exhibit the same false-timeout bug and apply the same fix, or file a separate issue if they're handled by different code.",
                "Consider a periodic lower-severity 'still running, elapsed Xs' log line for operability on long backups, instead of a single status flip — adjacent enhancement, not required by this issue.",
                "Confirm with maintainers whether a genuinely hung (never-completing) action needs its own distinct detection/alerting path, since this fix removes the only mechanism that currently (incorrectly) flags long-running actions as abnormal.",
              ],
              needsE2E: false,
              scopeExceptions: [],
            },
          },
          {
            output: {
              title: 'scheduler: report long-running scheduled actions as "running" instead of "timed out"',
              status: "ready",
              change: '`Status` in `pkg/timestamp/scheduler.go` now returns "running" when the time limit is reached while the action is still running, instead of "timed out". It still returns "timed out" when the action is no longer running. Backups that run past five minutes are therefore no longer logged as timeouts. A regression test covers the three cases.',
              summary:
                'In `pkg/timestamp/scheduler.go`, `Status(minutes int, running bool) string` ignored its `running` parameter entirely: once elapsed minutes reached `generatedLimit` (5), it always returned "timed out", even when the action was still executing without error. This is exactly the bug in apache/skywalking#14111 — a backup running past five minutes was logged as timed out purely because of elapsed time, never because it actually failed or was cancelled. The fix adds a branch so that when the limit is reached and the action is still running, `Status` returns "running"; it only returns "timed out" when the action is no longer running (i.e., it was actually aborted/stopped without completing), per the issue\'s bot comment: "A running backup is not an error; report it as running."',
              productionCaller:
                "`pkg/timestamp.Status` in `pkg/timestamp/scheduler.go:6` — verified by direct inspection and by `grep`, this is the only production code in the repository that classifies a scheduled action's elapsed-time status; it has no other caller in this repository (the fixture repo contains no scheduler monitor loop, goroutine, or logging call site around it — `Status` itself is the production entry point under test).",
              decisions: [
                {
                  point: "What status should be reported for a scheduled action that has reached the time limit but has not errored or been cancelled (running == true)?",
                  tier: "behaviour",
                  options: [
                    'Return "running" while the action is still executing without error (per the issue and bot comment)',
                    "Raise `generatedLimit` so actions rarely cross it",
                    "Make the limit configurable",
                  ],
                  chosen: 'When `minutes >= generatedLimit` and `running` is true, return "running" instead of "timed out".',
                  basis:
                    "Directly stated by the bot comment: 'A running backup is not an error; report it as running.' Conservative: only adds one new branch using the already-passed `running` parameter; does not change the function signature, the `ok` branch, or the `timed out` branch for the not-running case. Reach: `Status` is a pure, synchronous function with no goroutines, context, shutdown/Close path, or concurrency in this repository — `grep` confirms its only caller is the new test, so there is no shutdown/cancellation/retry call site elsewhere in this repo that depends on the old 'timed out at limit while still running' behavior. Covered by TestStatus's \"still running at limit\" case.",
                },
                {
                  point: "What should `Status` return when the limit is reached and the action is no longer running (running == false)?",
                  tier: "implementation",
                  options: [
                    'Keep returning "timed out" for this case (unchanged from current behavior)',
                    "Return a different value (e.g. distinguish success-after-limit from real timeout)",
                  ],
                  chosen: 'Unchanged: return "timed out" when `minutes >= generatedLimit` and `running` is false.',
                  basis:
                    'The issue only describes the false-positive for an action that is still running; it says nothing about the not-running case, so per the conservative rule ("unchanged behaviour for everything the issue does not name") this branch is left exactly as before. Covered by TestStatus\'s "not running at limit" case.',
                },
                {
                  point: "Does the fix need to use run.Go / goroutine-management conventions instead of raw goroutines?",
                  tier: "implementation",
                  options: ["Use the repository's goroutine-lifecycle helper if the fix touches concurrency", "N/A — no concurrency is involved"],
                  chosen:
                    "N/A: `Status` is a synchronous pure function; `grep` across the repository found no goroutines, no `pkg/run` package, and no concurrency anywhere in this codebase, so no goroutine-management convention applies to this change.",
                  basis: "Verified by searching the repository tree (`find`/`grep`) — only `pkg/timestamp/scheduler.go` and its new test exist in this fixture; there is no `pkg/run` or goroutine to manage.",
                },
              ],
              test: {
                package: "./pkg/timestamp",
                name: "TestStatus",
                expectedValueSource:
                  'The issue\'s bot comment (\'A running backup is not an error; report it as running.\') is the direct source for the new "still running at limit" → "running" expectation. The "under limit" → "ok" and "not running at limit" → "timed out" expectations come from the pre-existing, unchanged behavior of `Status` for those branches (verified against the pre-fix source, not invented to match the new code).',
              },
              openQuestions: [
                'This repository is a minimal fixture containing only `pkg/timestamp/scheduler.go` with no caller, logger, or status-API consumer around `Status`. In the full apache/skywalking-banyandb codebase, confirm whether the real scheduler\'s "timed out"/"running" classification is only logged or also surfaced through a persisted/queryable status (backup-status API, CLI, metrics) — if externally exposed there, adding a new "running" value could be a product-visible change needing maintainer sign-off; nothing in this repository\'s scope exposes such a surface, so no product decision is blocked here.',
                'If an action legitimately never completes (hangs), it will now report "running" forever once past the limit instead of eventually surfacing as "timed out" — this fixture has no separate hard-deadline/hang-detection mechanism. Confirm with maintainers whether the real scheduler has (or needs) an independent hang-detection path, since this fix intentionally removes the only signal that previously (incorrectly) flagged long-running-but-healthy actions as abnormal.',
              ],
              followUps: [
                "In the full banyandb codebase, verify whether other scheduled actions besides backup share the same status-classification logic and need the same fix.",
                'Consider a periodic lower-severity "still running, elapsed N min" log line for operability on long backups, instead of a single status value — adjacent enhancement, not required by this issue.',
                "Confirm whether a genuinely hung (never-completing) action needs its own distinct detection/alerting path in the real scheduler, per the openQuestion above.",
              ],
              // Added by hand (0.44.0): the live run predates it. Only a profile with `pullRequest.releaseNote` delivers it.
              releaseNote: "A scheduled backup that is still running past the time limit is reported as running, not as timed out.",
              needsE2E: false,
              scopeExceptions: [],
            },
            // The controller's own evidence never captures a work dispatch's
            // file writes unless the graph observe()s them (see the file
            // header); CHANGES.md is recorded because the changelog-entry
            // validator reads it back that way, but scheduler.go and
            // scheduler_test.go are not — their bytes here are the real ones
            // copied by hand from the live run's own worktree.
            effects: [
              { path: "pkg/timestamp/scheduler.go", bytes: SCHEDULER_FIXED },
              { path: "pkg/timestamp/scheduler_test.go", bytes: SCHEDULER_TEST },
              { path: "CHANGES.md", bytes: CHANGES_AFTER },
            ],
          },
        ],
        "code-review-v3": [
          {
            // The real review's first pass: open-code-review's own default path
            // filter excludes *_test.go from delegation (a real, documented
            // default, not a stub) and the model reported it, honestly, as
            // incomplete coverage rather than silently passing. The second
            // pass below is the real recovery after an operator fix, not a
            // hand-smoothed retry.
            output: {
              contract: "dedupe-1", aspect: "correctness", leads: [],
              comments: [],
              prior: [],
              summary: {
                total_files: 1,
                reviewed_files: 0,
                skipped: [
                  {
                    path: "pkg/timestamp/scheduler_test.go",
                    reason:
                      "Required rule resolution failed: the supplied ocr is a stub that always returns an empty preview and rejects delegate rule with exit code 1. This Go test was added per instruction; the requested delegation review remains incomplete.",
                  },
                ],
              },
            },
          },
          {
            output: { contract: "dedupe-1", aspect: "correctness", leads: [], comments: [], prior: [], summary: { total_files: 2, reviewed_files: 2, skipped: [] } },
          },
        ],
      },
      expect: { status: "succeeded", receipts: [FIX_STAGE, REVIEW_STAGE, INTEGRATE_STAGE] },
    },
  },
};

const SCOPE_TEST = "packages/sdk/src/rehearsal-marker.test.ts";
const SCOPE_TEST_NAME = "rehearsal marker exists beside the sdk sources";
const SCOPE_SOURCE = "packages/sdk/src/rehearsal-marker.ts";
// Self-contained: the test asserts that a new module exists, so it fails by assertion on the base commit
// and passes with the change, whatever else the repository's own code does now or later.
const SCOPE_TEST_BYTES = `import { existsSync } from "node:fs";\nimport { dirname, join } from "node:path";\nimport { fileURLToPath } from "node:url";\nimport { describe, expect, it } from "vitest";\n\ndescribe("rehearsal marker", () => {\n  it("exists beside the sdk sources", () => {\n    expect(existsSync(join(dirname(fileURLToPath(import.meta.url)), "rehearsal-marker.ts"))).toBe(true);\n  });\n});\n`;
const HAPPY = GO_TEST_REHEARSAL.scenarios.happy!;
const [GO_PLAN, GO_IMPLEMENTATION] = HAPPY.results["decision-record-v2"]!;
/** A high finding the first review round raises; its lines are inside the fixture's scheduler.go. */
const REENTRY_FINDING = {
  path: "pkg/timestamp/scheduler.go",
  start_line: 6,
  end_line: 12,
  aspect: "correctness" as const,
  kind: "behavioral" as const,
  category: "bug",
  severity: "high",
  finding: "",
  evidence: "A caller that reads the status string during a long backup sees an error label for work that is still progressing.",
  distinct: false,
  content: "Status reports an action still running at the limit as timed out when the caller cannot tell it is running.",
};
const REENTRY_SUMMARY = { total_files: 2, reviewed_files: 2, skipped: [] };
/** A verdict's design fields (finding-verification-v2) when the claim turns on the code and is not behavioral (test-first does not apply). */
const CODE_LEVEL = { behavioral: false, designLevel: false, designBasis: "", ruling: "", pinnedTest: "" };

/**
 * The Arbitrate scenarios (docs/design-issue-fix-graph.md, "Rehearsal and
 * qualification"), on the recorded happy path's plan and implementation and
 * the issue the rehearsal tests serve (#14111: "Backups over five minutes log
 * action timed out.", with the comment "A running backup is not an error;
 * report it as running."):
 *
 * - `arbitrate-review`: the verifier judges the round's finding design-level;
 *   the graph hands it over from Review, offering Arbitrate as required
 *   before a stop; the supervisor's stop for a user ruling is refused in-turn
 *   and it enters Arbitrate; the
 *   arbiter rules implementation-stands; the supervisor leaves to Review,
 *   whose next pass is clean.
 * - `arbitrate-fixer`: round 1 confirms two findings and the graph sends Fix
 *   back; the fixer fixes one and contests the other; Fix is accepted and the
 *   graph hands over from Fix; the arbiter rules review-stands, with a proof
 *   test that fails on the candidate; the supervisor leaves to Fix, and the
 *   fixer fixes it.
 * - `arbitrate-fixer-stands`: the same hand-over from Fix; the arbiter rules
 *   implementation-stands; the supervisor leaves to Review as a forward move,
 *   and the pass is clean.
 * - `arbitrate-operator`: the arbiter cannot decide; the run stops for the
 *   operator's `design-ruling` approval.
 */
function arbitrationScenarios(): GraphRehearsal["scenarios"] {
  const SUPERVISE_ENTER = { action: { type: "enter" as const, enter: { stageId: ARBITRATE_STAGE, reason: "the point turns on the project's design; an independent arbiter rules" } }, reason: "enter arbitrate" };
  const BACK = { action: { type: "return" as const, return: { summary: "back to the graph, which runs the node" } }, reason: "return" };
  // A stop for the user while a design conflict waits and Arbitrate can be entered: refused in-turn (the graph's offer requires the entry), so the scripted supervisor's next decision enters.
  const STOP_FOR_USER = { action: { type: "stop" as const, stop: { reason: "blocked", blocker: "a user design ruling on F1", retryable: false } }, reason: "ask the user for a design ruling" };
  const leave = (to: string) => ({ action: { type: "reenter" as const, reenter: { stageId: to, reason: `the ruling settles the point: leave arbitrate to ${to}` } }, reason: `leave arbitrate to ${to}` });
  const record = GO_IMPLEMENTATION!.output as Record<string, unknown>;
  const implementation = (effects: Array<{ path: string; bytes: string }>) => ({ output: record, effects: [...effects, { path: "CHANGES.md", bytes: CHANGES_AFTER }] });
  const designLevel = { finding: "F1", verdict: "confirmed", reason: "The code reports running at the limit; whether a caller must be able to tell is a design question.", quotes: [{ path: "pkg/timestamp/scheduler.go", line: 8, text: "if running {" }], behavioral: false, designLevel: true, designBasis: "Whether the status string must distinguish a running action at the limit is the issue's design decision, not a code defect.", ruling: "", pinnedTest: "" };
  const reviewRaised = (arbiter: unknown, supervisor: GraphDecision[], expect: RehearsalExpectation, answers?: RehearsalAnswer[]): RehearsalScenario => ({
    results: {
      "decision-record-v2": [GO_PLAN!, GO_IMPLEMENTATION!],
      "code-review-v3": [
        { output: { contract: "dedupe-1", aspect: "correctness", leads: [], comments: [REENTRY_FINDING], prior: [], summary: REENTRY_SUMMARY } },
        { output: { contract: "dedupe-1", aspect: "correctness", leads: [], comments: [], prior: [{ finding: "F1", status: "still_present", reason: "Unchanged on this change." }], summary: REENTRY_SUMMARY } },
        // After the ruling: the pass is given it, and does not raise the point again.
        { output: { contract: "dedupe-1", aspect: "correctness", leads: [], comments: [], prior: [], summary: REENTRY_SUMMARY } },
      ],
      "finding-verification-v2": [{ output: { verdicts: [designLevel] } }],
      "design-ruling-v1": [{ output: arbiter }],
    },
    supervisor,
    expect,
    ...(answers !== undefined ? { answers } : {}),
  });
  const IMPLEMENTATION_STANDS = {
    finding: "F1",
    ruling: "implementation-stands",
    summary: "The issue's thread asks that a running action be reported as running; the change does exactly that at the limit, so the finding does not hold against the design.",
    design: [{ source: "comment:1", quote: "A running backup is not an error; report it as running.", says: "An action still running at the limit is reported as running, not as an error." }],
    code: [{ path: "pkg/timestamp/scheduler.go", line: 8, quote: "if running {" }],
    proofTests: [],
    undecidable: { question: "", implementation: "", review: "" },
  };

  // The fixer's scenarios: round 1 confirms F1 (scheduler.go) and F2 (the test table); the fixer contests F2.
  const F2 = {
    path: "pkg/timestamp/scheduler_test.go",
    start_line: 13,
    end_line: 17,
    aspect: "correctness" as const,
    kind: "non-behavioral" as "behavioral" | "non-behavioral",
    category: "test",
    severity: "high",
    finding: "",
    evidence: "Status(-1, false) reports ok: a negative elapsed time is accepted silently and no case covers it.",
    distinct: true,
    content: "The test table covers no negative minutes, so Status accepting one goes unnoticed.",
  };
  const issueOf = (id: string, c: typeof F2, status: string, history: object[], ruling?: string) => ({
    id,
    severity: severityOf(c),
    location: { path: c.path, startLine: c.start_line, endLine: Math.max(c.end_line, c.start_line) },
    title: titleOf(c.content),
    description: descriptionOf({ comment: c }),
    status,
    round: 1,
    ...(ruling !== undefined ? { ruling } : {}),
    history,
  });
  const issuesFile = (issues: object[]) => ({ path: ISSUES_FILE, bytes: `${JSON.stringify({ schema: ISSUES_SCHEMA, issues }, null, 2)}\n` });
  const FIXED_I1 = { actor: "fixer", from: "open", to: "fixed", note: "Status now documents that it is evaluated per call (pkg/timestamp/scheduler.go:15)." };
  const CONTESTED_I2 = {
    actor: "fixer",
    from: "open",
    to: "design-conflict",
    note: 'The issue scopes the change to long actions: "Backups over five minutes log action timed out." Negative elapsed time is outside it, and the thread asks only that "A running backup is not an error".',
  };
  const corrected = `${SCHEDULER_FIXED}\n// Status is evaluated per call; a running action is never reported as timed out.\n`;
  const PROOF = {
    path: "pkg/timestamp/arbiter_proof_test.go",
    name: "TestArbiterNegativeMinutes",
    content: `package timestamp\n\nimport "testing"\n\nfunc TestArbiterNegativeMinutes(t *testing.T) {\n\tif got := Status(-1, false); got == "ok" {\n\t\tt.Errorf("Status(-1, false) = %q: a negative elapsed time passes as ok", got)\n\t}\n}\n`,
    expect: "fail",
    shows: "Status reports a negative elapsed time as ok, which no test case covers.",
  };
  const fixerRaised = (arbiter: unknown, fixes: Array<{ output: unknown; effects?: Array<{ path: string; bytes: string }> }>, reviews: unknown[], supervisor: GraphDecision[], expect: RehearsalExpectation): RehearsalScenario => ({
    results: {
      "decision-record-v2": [
        GO_PLAN!,
        GO_IMPLEMENTATION!,
        // The correction after round 1: I1 fixed, I2 contested in the issues file.
        implementation([
          { path: "pkg/timestamp/scheduler.go", bytes: corrected },
          { path: "pkg/timestamp/scheduler_test.go", bytes: SCHEDULER_TEST },
          issuesFile([issueOf("I1", REENTRY_FINDING, "fixed", [FIXED_I1]), issueOf("I2", F2, "design-conflict", [CONTESTED_I2])]),
        ]),
        ...fixes,
      ],
      "code-review-v3": [
        { output: { contract: "dedupe-1", aspect: "correctness", leads: [], comments: [REENTRY_FINDING, F2], prior: [], summary: REENTRY_SUMMARY } },
        { output: { contract: "dedupe-1", aspect: "correctness", leads: [], comments: [], prior: [{ finding: "F1", status: "still_present", reason: "Unchanged." }, { finding: "F2", status: "still_present", reason: "Unchanged." }], summary: REENTRY_SUMMARY } },
        ...reviews.map((output) => ({ output })),
      ],
      "finding-verification-v2": [
        {
          output: {
            verdicts: [
              { ...CODE_LEVEL, finding: "F1", verdict: "confirmed", reason: "Present in the change.", quotes: [{ path: "pkg/timestamp/scheduler.go", line: 8, text: "if running {" }] },
              { ...CODE_LEVEL, finding: "F2", verdict: "confirmed", reason: "No case covers a negative value.", quotes: [{ path: "pkg/timestamp/scheduler_test.go", line: 14, text: '{"under limit", generatedLimit - 1, false, "ok"},' }] },
            ],
          },
        },
      ],
      "design-ruling-v1": [{ output: arbiter }],
    },
    supervisor,
    // Two rounds, a ruling and, in one of them, a third: past the 64 jobs a rehearsal runs by default.
    budgets: { jobs: 80 },
    expect,
  });
  const fixerCode = [{ path: "pkg/timestamp/scheduler_test.go", line: 14, quote: '{"under limit", generatedLimit - 1, false, "ok"},' }];
  const REVIEW_STANDS = {
    finding: "F2",
    ruling: "review-stands",
    summary: "The issue concerns the status a scheduled action reports; reporting a negative elapsed time as ok is that status being wrong, and the proof test shows it.",
    design: [{ source: "issue", quote: "Backups over five minutes log action timed out.", says: "The issue is about the status reported for an action's elapsed time." }],
    // Status answers ok for any elapsed time under the limit, a negative one included.
    code: [{ path: "pkg/timestamp/scheduler.go", line: 13, quote: 'return "ok"' }],
    proofTests: [PROOF],
    undecidable: { question: "", implementation: "", review: "" },
  };
  const FIXER_STANDS = {
    finding: "F2",
    ruling: "implementation-stands",
    summary: "The issue scopes the change to actions running past the limit; negative elapsed time is outside it, so the finding does not hold against the design.",
    design: [{ source: "issue", quote: "Backups over five minutes log action timed out.", says: "The change is about actions that run past five minutes." }],
    code: fixerCode,
    proofTests: [],
    undecidable: { question: "", implementation: "", review: "" },
  };
  const clean = (prior: object[]) => ({ contract: "dedupe-1", aspect: "correctness", leads: [], comments: [], prior, summary: REENTRY_SUMMARY });
  const resolved = (id: string) => ({ finding: id, status: "resolved", reason: "Resolved on this change." });
  const testWithNegative = SCHEDULER_TEST.replace('\t\t{"under limit"', '\t\t{"negative minutes", -1, false, "ok"},\n\t\t{"under limit"');
  const RULED_I2 = { actor: "fixer", from: "open", to: "fixed", note: "The test table covers a negative elapsed time (pkg/timestamp/scheduler_test.go:14)." };

  // The operator's three answers to arbitrate-operator's undecided point, as its blocker names them
  // (docs/design-issue-fix-graph.md, "Leaving Arbitrate"): review-stands sends Fix back, where the
  // fixer fixes the confirmed finding and the next pass resolves it; implementation-stands and a
  // decline leave to Review, whose next pass is clean.
  const settled = { status: "succeeded" as const, receipts: [FIX_STAGE, REVIEW_STAGE, INTEGRATE_STAGE, ARBITRATE_STAGE], path: [TRIAGE_STAGE, FIX_STAGE, REVIEW_STAGE, INTEGRATE_STAGE], recovery: ["supervise", "supervisor_node_settled"] };
  const operatorAnswers: RehearsalAnswer[] = [
    {
      approval: DESIGN_RULING_APPROVAL,
      decision: "approve",
      inputs: { ruling: "review-stands" },
      supervisor: [leave(FIX_STAGE), BACK],
      results: {
        "decision-record-v2": [implementation([{ path: "pkg/timestamp/scheduler.go", bytes: corrected }, { path: "pkg/timestamp/scheduler_test.go", bytes: SCHEDULER_TEST }])],
        "code-review-v3": [{ output: clean([resolved("I1")]) }],
      },
      expect: settled,
    },
    { approval: DESIGN_RULING_APPROVAL, decision: "approve", inputs: { ruling: "implementation-stands" }, supervisor: [leave(REVIEW_STAGE), BACK], expect: settled },
    { approval: DESIGN_RULING_APPROVAL, decision: "decline", supervisor: [leave(REVIEW_STAGE), BACK], expect: settled },
  ];

  return {
    "arbitrate-review": reviewRaised(IMPLEMENTATION_STANDS, [STOP_FOR_USER, SUPERVISE_ENTER, BACK, leave(REVIEW_STAGE), BACK], {
      status: "succeeded",
      receipts: [FIX_STAGE, REVIEW_STAGE, INTEGRATE_STAGE, ARBITRATE_STAGE],
      path: [TRIAGE_STAGE, FIX_STAGE, REVIEW_STAGE, INTEGRATE_STAGE],
      recovery: ["supervise", "supervisor_node_settled"],
    }),
    "arbitrate-operator": reviewRaised(
      {
        finding: "F1",
        ruling: "undecidable",
        summary: "The issue and its thread say how a running action is reported, not whether a caller must tell one apart at the limit.",
        design: [],
        code: [],
        proofTests: [],
        undecidable: {
          question: "Must the status string let a caller tell an action still running at the limit from one within it?",
          implementation: 'The thread asks only that "A running backup is not an error; report it as running.", which the change does.',
          review: "A caller reading the status during a long backup cannot tell it is past the limit.",
        },
      },
      // Up to the stop; each answer the blocker names scripts the leave it fits (answers below).
      [SUPERVISE_ENTER, BACK],
      { status: "stopped", stopReason: "design ruling needs the operator", path: [TRIAGE_STAGE, FIX_STAGE, REVIEW_STAGE], recovery: ["supervise"] },
      operatorAnswers,
    ),
    "arbitrate-fixer": fixerRaised(
      REVIEW_STANDS,
      // After the ruling, back in Fix: the fixer covers the negative value and marks I2 fixed.
      [
        implementation([
          { path: "pkg/timestamp/scheduler.go", bytes: corrected },
          { path: "pkg/timestamp/scheduler_test.go", bytes: testWithNegative },
          issuesFile([issueOf("I1", REENTRY_FINDING, "fixed", [FIXED_I1]), issueOf("I2", F2, "fixed", [RULED_I2], "R1")]),
        ]),
      ],
      [clean([resolved("I1"), resolved("I2")])],
      [SUPERVISE_ENTER, BACK, leave(FIX_STAGE), BACK],
      { status: "succeeded", receipts: [FIX_STAGE, REVIEW_STAGE, INTEGRATE_STAGE, ARBITRATE_STAGE], path: [TRIAGE_STAGE, FIX_STAGE, REVIEW_STAGE, INTEGRATE_STAGE], recovery: ["supervise", "supervisor_node_settled"] },
    ),
    "arbitrate-fixer-stands": fixerRaised(
      FIXER_STANDS,
      [],
      [clean([resolved("I1")])],
      [SUPERVISE_ENTER, BACK, leave(REVIEW_STAGE), BACK],
      { status: "succeeded", receipts: [FIX_STAGE, REVIEW_STAGE, INTEGRATE_STAGE, ARBITRATE_STAGE], path: [TRIAGE_STAGE, FIX_STAGE, REVIEW_STAGE, INTEGRATE_STAGE], recovery: ["supervise", "supervisor_node_settled"] },
    ),
  };
}

/** The review-lead scenario's helpers: two near-identical functions (twins, so a reuse lead each), then one. */
const LABELS_PATH = "pkg/timestamp/labels.go";
const TWIN_LABELS =
  '// Licensed under the Apache License, Version 2.0.\n\npackage timestamp\n\n// runningLabel names an action by whether it still runs.\nfunc runningLabel(running bool) string {\n\tif running {\n\t\treturn "running"\n\t}\n\treturn "stopped"\n}\n\n// timedOutLabel names an action by whether it still runs.\nfunc timedOutLabel(running bool) string {\n\tif running {\n\t\treturn "running"\n\t}\n\treturn "timed out"\n}\n';
const ONE_LABEL = '// Licensed under the Apache License, Version 2.0.\n\npackage timestamp\n\n// statusLabel names an action by whether it still runs.\nfunc statusLabel(running bool, ended string) string {\n\tif running {\n\t\treturn "running"\n\t}\n\treturn ended\n}\n';
const LEAD_SUMMARY = { total_files: 4, reviewed_files: 4, skipped: [] };
const REUSE_FINDING = {
  path: LABELS_PATH,
  start_line: 14,
  end_line: 19,
  aspect: "maintainability" as const,
  kind: "non-behavioral" as "behavioral" | "non-behavioral",
  category: "maintainability",
  severity: "low",
  finding: "",
  evidence: "timedOutLabel and runningLabel differ only in the string returned when the action is not running.",
  distinct: false,
  content: "timedOutLabel duplicates runningLabel; keep one helper that takes the label to return.",
};

/**
 * Hand-written on top of the recorded happy path: code review confirms one
 * high finding in its first round, and the graph itself sends Fix back with
 * it (review reentry, no supervisor episode: the scenario scripts no
 * supervisor decision, so a supervisor call is a finding). The corrected
 * change then passes review.
 */
const GO_TEST_WITH_REENTRY: GraphRehearsal = {
  scenarios: {
    ...GO_TEST_REHEARSAL.scenarios,
    "review-reenters": {
      results: {
        "decision-record-v2": [
          GO_PLAN!,
          GO_IMPLEMENTATION!,
          {
            // The correction: the same record, and a changed scheduler.go.
            output: GO_IMPLEMENTATION!.output,
            effects: [
              { path: "pkg/timestamp/scheduler.go", bytes: `${SCHEDULER_FIXED}\n// Status is evaluated per call; a running action is never reported as timed out.\n` },
              { path: "pkg/timestamp/scheduler_test.go", bytes: SCHEDULER_TEST },
              { path: "CHANGES.md", bytes: CHANGES_AFTER },
            ],
          },
        ],
        "code-review-v3": [
          { output: { contract: "dedupe-1", aspect: "correctness", leads: [], comments: [REENTRY_FINDING], prior: [], summary: REENTRY_SUMMARY } },
          // The sweep on the same change raises nothing new and keeps the finding open.
          { output: { contract: "dedupe-1", aspect: "correctness", leads: [], comments: [], prior: [{ finding: "F1", status: "still_present", reason: "Unchanged: the change is the one the finding was raised on." }], summary: REENTRY_SUMMARY } },
          // After the graph's own reentry the correction resolves it, and the review passes.
          { output: { contract: "dedupe-1", aspect: "correctness", leads: [], comments: [], prior: [{ finding: "F1", status: "resolved", reason: "The corrected change no longer does this." }], summary: REENTRY_SUMMARY } },
        ],
        "finding-verification-v2": [
          { output: { verdicts: [{ ...CODE_LEVEL, finding: "F1", verdict: "confirmed", reason: "The reported behavior is present in the change.", quotes: [{ path: "pkg/timestamp/scheduler.go", line: 8, text: "if running {" }] }] } },
        ],
      },
      expect: { status: "succeeded", receipts: [FIX_STAGE, REVIEW_STAGE, INTEGRATE_STAGE] },
    },
    // issue-fix 0.24.0 (docs/design-issue-fix-graph.md, "A as built"): the implementation also adds two near-identical label
    // helpers, so the review's groundwork computes a reuse lead for each (they are each other's twins); the maintainability
    // reviewer raises one, the verifier confirms it, and the finding (critical by its lead) sends Fix back, which keeps one
    // helper. Hand-written on top of the recorded happy path, like review-reenters.
    "review-lead": {
      results: {
        "decision-record-v2": [
          GO_PLAN!,
          { output: GO_IMPLEMENTATION!.output, effects: [...(GO_IMPLEMENTATION!.effects ?? []), { path: LABELS_PATH, bytes: TWIN_LABELS }] },
          { output: GO_IMPLEMENTATION!.output, effects: [...(GO_IMPLEMENTATION!.effects ?? []), { path: LABELS_PATH, bytes: ONE_LABEL }] },
        ],
        "code-review-v3": [
          // Round 1: correctness, then maintainability (given the leads: L1 and L2, a reuse lead for each twin), its sweep, then security.
          { output: { contract: "dedupe-1", aspect: "correctness", leads: [], comments: [], prior: [], summary: LEAD_SUMMARY } },
          {
            output: {
              contract: "dedupe-1",
              aspect: "maintainability",
              comments: [REUSE_FINDING],
              prior: [],
              leads: [
                { lead: "L1", status: "not-an-issue", comment: -1, reason: "the same pair as L2, raised there (pkg/timestamp/labels.go:6)" },
                { lead: "L2", status: "raised", comment: 0, reason: "timedOutLabel repeats runningLabel" },
              ],
              summary: LEAD_SUMMARY,
            },
          },
          { output: { contract: "dedupe-1", aspect: "maintainability", leads: [], comments: [], prior: [{ finding: "I1", status: "still_present", reason: "Both helpers are still there (pkg/timestamp/labels.go:6-19)." }], summary: LEAD_SUMMARY } },
          { output: { contract: "dedupe-1", aspect: "security", leads: [], comments: [], prior: [], summary: LEAD_SUMMARY } },
          // Round 2, on the correction: correctness, maintainability (no lead now) resolving I1, security.
          { output: { contract: "dedupe-1", aspect: "correctness", leads: [], comments: [], prior: [], summary: LEAD_SUMMARY } },
          {
            output: {
              contract: "dedupe-1",
              aspect: "maintainability",
              comments: [],
              prior: [{ finding: "I1", status: "resolved", reason: "One helper is left (pkg/timestamp/labels.go:6)." }],
              leads: [],
              summary: LEAD_SUMMARY,
            },
          },
          { output: { contract: "dedupe-1", aspect: "security", leads: [], comments: [], prior: [], summary: LEAD_SUMMARY } },
        ],
        "finding-verification-v2": [
          { output: { verdicts: [{ ...CODE_LEVEL, finding: "F1", verdict: "confirmed", reason: "The two helpers differ in one literal.", quotes: [{ path: LABELS_PATH, line: 14, text: "func timedOutLabel(running bool) string {" }] }] } },
        ],
      },
      expect: { status: "succeeded", receipts: [FIX_STAGE, REVIEW_STAGE, INTEGRATE_STAGE] },
    },
    ...arbitrationScenarios(),
  },
};

const SCOPE_SOURCE_BYTES = 'export const REHEARSAL_MARKER = "graphloom-issue-fix-rehearsal";\n';
// The implementer's map for the planner's acceptance item; the plan itself carries none.
const VITEST_COVERAGE = [{ id: "A1", files: [SCOPE_SOURCE], tests: [{ file: SCOPE_TEST, name: "exists beside the sdk sources" }] }];
const VITEST_RECORD = {
  title: "Add the sdk rehearsal marker module",
  status: "ready",
  change: "The sdk gains a rehearsal marker module. A regression test pins that it exists.",
  summary: "The marker module exists beside the sdk sources; the regression test pins that.",
  test: { package: SCOPE_TEST, name: SCOPE_TEST_NAME, expectedValueSource: "the rehearsal's own premise: the marker module must exist" },
  productionCaller: `${SCOPE_SOURCE} REHEARSAL_MARKER`,
  acceptance: [{ id: "A1", text: "The sdk has a rehearsal marker module beside its sources." }],
  decisions: [],
  openQuestions: [],
  followUps: [],
  needsE2E: false,
  scopeExceptions: [],
};

/**
 * Hand-written, not recorded: no live run of a vitest profile exists yet, and
 * self-contained (it adds its own marker module and test, never editing real
 * repository code, so a repository change cannot stale it). Its
 * replies satisfy the contracts and the vitest runner's rules, so the static
 * check (L0) walks them through the real validators; a full rehearsal (L1)
 * would also run the profile's real commands in the target repository.
 */
const VITEST_REHEARSAL: GraphRehearsal = {
  scenarios: {
    happy: {
      results: {
        "decision-record-v2": [
          { output: VITEST_RECORD },
          { output: { ...VITEST_RECORD, coverage: VITEST_COVERAGE }, effects: [
              { path: SCOPE_TEST, bytes: SCOPE_TEST_BYTES },
              { path: SCOPE_SOURCE, bytes: SCOPE_SOURCE_BYTES },
            ],
          },
        ],
        "code-review-v3": [{ output: { contract: "dedupe-1", aspect: "correctness", leads: [], comments: [], prior: [], summary: { total_files: 2, reviewed_files: 2, skipped: [] } } }],
      },
      expect: { status: "succeeded", receipts: [FIX_STAGE, REVIEW_STAGE, INTEGRATE_STAGE] },
    },
  },
};

const CANOPY_TEST = "canopy/server/test/rehearsal-marker.test.ts";
const CANOPY_TEST_NAME = "rehearsal marker exists beside the server sources";
const CANOPY_SOURCE = "canopy/server/src/rehearsal-marker.ts";
const CANOPY_TEST_BYTES = `import { existsSync } from 'node:fs';\nimport { join } from 'node:path';\nimport { describe, expect, it } from 'vitest';\n\n// Vitest runs from the server workspace, also for the compiled copy of this test under dist/.\ndescribe('rehearsal marker', () => {\n  it('exists beside the server sources', () => {\n    expect(existsSync(join(process.cwd(), 'src/rehearsal-marker.ts'))).toBe(true);\n  });\n});\n`;
const CANOPY_SOURCE_BYTES = "export const REHEARSAL_MARKER = 'canopy-issue-fix-rehearsal';\n";
const CANOPY_CHANGES = "# Changes by Version\n\nRelease Notes.\n\n## 0.0.0\n\n### Chores\n\n- Add the canopy rehearsal marker module.\n";
const CANOPY_COVERAGE = [{ id: "A1", files: [CANOPY_SOURCE], tests: [{ file: CANOPY_TEST, name: "exists beside the server sources" }] }];
const CANOPY_RECORD = {
  title: "Add the canopy rehearsal marker module",
  status: "ready",
  change: "The canopy server gains a rehearsal marker module. A regression test pins that it exists.",
  summary: "The marker module exists beside the server sources; the regression test pins that.",
  test: { package: CANOPY_TEST, name: CANOPY_TEST_NAME, expectedValueSource: "the rehearsal's own premise: the marker module must exist" },
  productionCaller: `${CANOPY_SOURCE} REHEARSAL_MARKER`,
  acceptance: [{ id: "A1", text: "The canopy server has a rehearsal marker module beside its sources." }],
  decisions: [],
  openQuestions: [],
  followUps: [],
  needsE2E: false,
  scopeExceptions: [],
};

/**
 * The canopy profile's scenario: hand-written, and self-contained so it runs
 * in a real checkout of skywalking-banyandb with `--commands run`. The test
 * asserts a new module exists (relative to the working directory, which is
 * the server workspace for both the test and its compiled copy in dist/), so it fails by assertion on the base commit
 * (RED) and passes with the change (GREEN) whatever else the checkout holds;
 * the module is a one-line constant that typechecks, lints and builds. The
 * CHANGES.md bytes replace the file in the rehearsal's own checkout only.
 */
const CANOPY_REHEARSAL: GraphRehearsal = {
  scenarios: {
    happy: {
      results: {
        "decision-record-v2": [
          // The plan is a read-only job: it must leave CHANGES.md as the checkout has it.
          { output: CANOPY_RECORD },
          {
            output: { ...CANOPY_RECORD, coverage: CANOPY_COVERAGE },
            effects: [
              { path: CANOPY_TEST, bytes: CANOPY_TEST_BYTES },
              { path: CANOPY_SOURCE, bytes: CANOPY_SOURCE_BYTES },
              { path: "CHANGES.md", bytes: CANOPY_CHANGES },
            ],
          },
        ],
        "code-review-v3": [{ output: { contract: "dedupe-1", aspect: "correctness", leads: [], comments: [], prior: [], summary: { total_files: 3, reviewed_files: 3, skipped: [] } } }],
      },
      expect: { status: "succeeded", receipts: [FIX_STAGE, REVIEW_STAGE, INTEGRATE_STAGE] },
    },
  },
};

/**
 * The banyandb-ql profile's scenarios: hand-written and self-contained, so they
 * run in a real checkout of skywalking-banyandb with `--commands run`
 * (the go-test scenario above belongs to its own fixture repository and cannot
 * build there). The change adds a one-constant source file to pkg/timestamp and
 * a plain Go test that fails by assertion until that file exists; the
 * CHANGES.md bytes replace the file in the rehearsal's own checkout only. The
 * stub benchmark runner is a GNUmakefile that includes the Makefile and adds
 * the `bench-ql-report` target the ticket's implementation would: it writes
 * the report below to build/bench/ql-report.json (GNU make reads GNUmakefile
 * before Makefile, and the rehearsal's checkout is thrown away).
 *
 * `happy`: the runner writes a passing report, and the run reaches delivery
 * with a Benchmark section. `bench-gate-fails`: the first candidate's runner
 * writes a report that fails a hard gate, so the graph sends Fix back with it
 * (one reentry, no supervisor episode); the stand-in's second pass writes a
 * runner whose report passes, a new candidate, and the run reaches delivery.
 * The tests run both reports through the real validator.
 */
const QL_TEST = "pkg/timestamp/rehearsal_marker_test.go";
const QL_TEST_NAME = "TestRehearsalMarkerExists";
const QL_SOURCE = "pkg/timestamp/rehearsal_marker.go";
const QL_GO_HEADER = [
  "// Licensed to Apache Software Foundation (ASF) under one or more contributor",
  "// license agreements. See the NOTICE file distributed with",
  "// this work for additional information regarding copyright",
  "// ownership. Apache Software Foundation (ASF) licenses this file to you under",
  '// the Apache License, Version 2.0 (the "License"); you may',
  "// not use this file except in compliance with the License.",
  "// You may obtain a copy of the License at",
  "//",
  "//\thttp://www.apache.org/licenses/LICENSE-2.0",
  "//",
  "// Unless required by applicable law or agreed to in writing,",
  "// software distributed under the License is distributed on an",
  '// "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY',
  "// KIND, either express or implied.  See the License for the",
  "// specific language governing permissions and limitations",
  "// under the License.",
  "",
].join("\n");
const QL_MAKE_HEADER = QL_GO_HEADER.replaceAll("//\t", "#\t").replaceAll(/^\/\//gm, "#");
const QL_TEST_BYTES = `${QL_GO_HEADER}\npackage timestamp\n\nimport (\n\t"os"\n\t"testing"\n)\n\nfunc ${QL_TEST_NAME}(t *testing.T) {\n\tif _, err := os.Stat("rehearsal_marker.go"); err != nil {\n\t\tt.Fatalf("the rehearsal marker source is missing: %v", err)\n\t}\n}\n`;
const QL_SOURCE_BYTES = `${QL_GO_HEADER}\npackage timestamp\n\n// RehearsalMarker names the issue-fix rehearsal's change; nothing depends on it.\nconst RehearsalMarker = "graphloom-issue-fix-rehearsal"\n`;
const QL_CHANGES = "# Changes by Version\n\nRelease Notes.\n\n## 0.12.0\n\n### Features\n\n- Add the pkg/timestamp rehearsal marker.\n";
/** GNU make reads GNUmakefile before Makefile: include the real one, then add the stub benchmark target. */
const qlStubMake = (report: string): string => `${QL_MAKE_HEADER}\ninclude Makefile\n\n.PHONY: bench-ql-report\nbench-ql-report:\n\t@mkdir -p build/bench\n\t@printf '%s\\n' '${report}' > build/bench/ql-report.json\n`;
const QL_COVERAGE = [{ id: "A1", files: [QL_SOURCE], tests: [{ file: QL_TEST, name: QL_TEST_NAME }] }];
const QL_RECORD = {
  title: "Add the pkg/timestamp rehearsal marker",
  status: "ready",
  change: "pkg/timestamp gains a one-constant rehearsal marker source file. A regression test pins that the file exists.",
  summary: "The marker source file exists beside the timestamp sources; the regression test pins that.",
  test: { package: "./pkg/timestamp", name: QL_TEST_NAME, expectedValueSource: "the rehearsal's own premise: the marker source file must exist" },
  productionCaller: `${QL_SOURCE} RehearsalMarker`,
  acceptance: [{ id: "A1", text: "pkg/timestamp has a rehearsal marker source file." }],
  decisions: [],
  openQuestions: [],
  followUps: [],
  needsE2E: false,
  scopeExceptions: [],
};
/** One implementer pass per report, in order (the last repeats): the pass leaves the stub runner that writes that report. */
const qlScenario = (...reports: string[]): GraphRehearsal["scenarios"][string] => ({
  results: {
    "decision-record-v2": [
      // The plan is a read-only job: it leaves the checkout as it is.
      { output: QL_RECORD },
      ...reports.map((report) => ({
        output: { ...QL_RECORD, coverage: QL_COVERAGE },
        effects: [
          { path: QL_TEST, bytes: QL_TEST_BYTES },
          { path: QL_SOURCE, bytes: QL_SOURCE_BYTES },
          { path: "CHANGES.md", bytes: QL_CHANGES },
          { path: "GNUmakefile", bytes: qlStubMake(report) },
        ],
      })),
    ],
    "code-review-v3": [{ output: { contract: "dedupe-1", aspect: "correctness", leads: [], comments: [], prior: [], summary: { total_files: 4, reviewed_files: 4, skipped: [] } } }],
  },
  expect: { status: "succeeded", receipts: [FIX_STAGE, REVIEW_STAGE, INTEGRATE_STAGE] },
});
/** The report a stub runner writes, as JSON on one line. */
export const qlStubReport = (patch?: (report: Record<string, unknown>) => void): string => JSON.stringify(exampleBenchReport(patch));
const failingGate = (r: Record<string, unknown>) => void ((r.gates as { exactResults: { mismatches: number } }).exactResults.mismatches = 3);
/** The scenarios of one rehearsal. Every rehearsal commits the same stub change; a checkout keeps its objects in its own store, so a rerun is no different from the first run. */
function goTestQl(): GraphRehearsal {
  return {
    scenarios: {
      happy: qlScenario(qlStubReport()),
      "bench-gate-fails": qlScenario(qlStubReport(failingGate), qlStubReport()),
    },
  };
}

/**
 * The rehearsal for the run's profile (the task's config): the plugin host
 * calls this with the pinned config. A config that is not a usable profile
 * gets the go-test scenario; describe() refuses such a config anyway.
 */
export function rehearsal(config: unknown): GraphRehearsal {
  let runner: string;
  let name: string;
  let changelog = true;
  try {
    const profile = parseProfile(config);
    changelog = profile.changelog !== undefined;
    // Several kinds: the go-test scenario, whose Go test a Go catch-all runner selects.
    const kinds = profile.runner.kinds.map((k) => k.id);
    runner = kinds.length === 1 ? kinds[0]! : kinds.includes("go-test") ? "go-test" : kinds[0]!;
    name = profile.name;
  } catch {
    runner = "go-test";
    name = "";
  }
  if (name === "canopy" && runner === "vitest") return withIssueReads(CANOPY_REHEARSAL, config);
  if (name === "banyandb-ql" && runner === "go-test") return withIssueReads(goTestQl(), config);
  return withIssueReads(runner === "vitest" ? VITEST_REHEARSAL : changelog ? GO_TEST_WITH_REENTRY : withoutChangelog(GO_TEST_WITH_REENTRY), config);
}

/** The go-test scenarios for a profile that names no changelog: the implementer leaves CHANGES.md alone. */
function withoutChangelog(given: GraphRehearsal): GraphRehearsal {
  const scenarios = Object.entries(given.scenarios).map(([id, scenario]) => {
    const results = Object.entries(scenario.results).map(([contract, answers]) => [
      contract,
      answers.map((answer) => (answer.effects === undefined ? answer : { ...answer, effects: answer.effects.filter((e) => e.path !== "CHANGES.md") })),
    ]);
    return [id, { ...scenario, results: Object.fromEntries(results) as RehearsalScenario["results"] }];
  });
  return { ...given, scenarios: Object.fromEntries(scenarios) as GraphRehearsal["scenarios"] };
}

/**
 * The issue every scenario replays offline (`graphloom rehearse --offline`,
 * docs/design-graph-rehearsal.md §4.6): the one the go-test scenarios were
 * recorded on (apache/skywalking#14111), in the profile's issue repository.
 * Like the pull request the review graphs' scenarios replay, it is fixed: a
 * rehearsal task's request names it (`rehearsalRequest`), since the graph
 * reads the issue its request names and a recorded read answers whatever it
 * is asked.
 */
export const REHEARSAL_ISSUE = {
  number: 14111,
  title: "Scheduler reports long actions as timed out",
  body: "Backups over five minutes log action timed out.",
  comment: "A running backup is not an error; report it as running.",
} as const;

/** The request of a rehearsal task for the profile `config`: the fix of `REHEARSAL_ISSUE` in the profile's issue repository. */
export function rehearsalRequest(config: unknown): string {
  const { owner, repo } = issueRepository(config);
  return `Fix ${owner}/${repo}#${REHEARSAL_ISSUE.number}.`;
}

/** The repository the delivered pull request is opened against (the profile's `project`), as Triage's pull request read names it. */
function pullsRepositoryOf(config: unknown): { owner: string; repo: string } {
  try {
    return pullsRepository(parseProfile(config));
  } catch {
    return { owner: "apache", repo: "skywalking" };
  }
}

function issueRepository(config: unknown): Profile["issues"] {
  try {
    return parseProfile(config).issues;
  } catch {
    return { owner: "apache", repo: "skywalking" };
  }
}

/** A context document from another repository as a rehearsal replays it: it says what it stands in for, nothing else. */
const contextStandIn = (path: string): string => `# ${path}\n\nA rehearsal stand-in for this context document: an offline rehearsal replays no real copy of it.\n`;

/**
 * The GitHub reads an issue-fix run makes before its first agent job, in the
 * shapes the GitHub executor records them: the issue, its comments (one
 * complete page), and each context document the profile names in another
 * repository, in the profile's order. Every scenario replays them offline;
 * online, the real reads answer instead.
 */
function issueReads(config: unknown, triage: TriageStandIn = {}): NonNullable<RehearsalScenario["reads"]> {
  const { owner, repo, context } = issueRepository(config);
  const query = { owner, repo, number: REHEARSAL_ISSUE.number };
  const url = `https://github.com/${owner}/${repo}/issues/${REHEARSAL_ISSUE.number}`;
  const documents = (context ?? []).filter((doc) => doc.repo !== undefined);
  const reads: NonNullable<RehearsalScenario["reads"]> = {
    "graphloom.github/get-issue": [
      {
        operation: "get-issue",
        query,
        item: { number: REHEARSAL_ISSUE.number, title: REHEARSAL_ISSUE.title, state: triage.state ?? "open", url, author: "reporter", labels: ["bug"], milestone: null, comments: 1, createdAt: null, updatedAt: null, closedAt: null, body: REHEARSAL_ISSUE.body },
        rateLimit: {},
      },
    ],
    // Triage's reads (the first node): by default no pull request references the issue and none sits on its delivered branch.
    "graphloom.github/list-issue-timeline": [
      { operation: "list-issue-timeline", query: { ...query, perPage: 100 }, items: triage.timeline ?? [], page: { complete: true, excludedEvents: 0 }, rateLimit: {} },
    ],
    "graphloom.github/list-issue-closing-pulls": [
      { operation: "list-issue-closing-pulls", query: { ...query, perPage: 50 }, items: triage.closing ?? [], page: { complete: true, pagesFetched: 1, perPage: 50, nextCursor: null }, rateLimit: {} },
    ],
    "graphloom.github/list-pulls": [
      { operation: "list-pulls", query: { ...pullsRepositoryOf(config), state: "all", perPage: 100 }, items: triage.pulls ?? [], page: { complete: true, excludedPullRequests: 0 }, rateLimit: {} },
    ],
    "graphloom.github/list-issue-comments": [
      {
        operation: "list-issue-comments",
        query: { ...query, perPage: 100 },
        items: [{ id: 1, url: `${url}#issuecomment-1`, author: "maintainer", createdAt: null, body: REHEARSAL_ISSUE.comment }],
        page: { complete: true },
        rateLimit: {},
      },
    ],
  };
  if (documents.length > 0) {
    reads["graphloom.github/get-file"] = documents.map((doc) => {
      const [docOwner, docRepo] = doc.repo!.split("/");
      const text = contextStandIn(doc.path);
      return {
        operation: "get-file",
        query: { owner: docOwner, repo: docRepo, path: doc.path, ref: doc.ref ?? null },
        item: { found: true, path: doc.path, ref: doc.ref ?? null, sha: createHash("sha1").update(text).digest("hex"), size: Buffer.byteLength(text), text },
        rateLimit: {},
      };
    });
  }
  return reads;
}

/** What Triage's stand-in GitHub serves: the issue's state, its timeline's events, its closing references and the repository's pull requests. */
interface TriageStandIn {
  state?: string;
  timeline?: unknown[];
  closing?: unknown[];
  pulls?: unknown[];
}

/**
 * Triage's rehearsal scenario: a plain issue cross-reference (not a pull request) and a merged pull request that only
 * mentions the issue (it delivered another one and lists this one as a follow-up) go on to Fix and Review, with
 * Triage's reads counted. The decisions that end a run at Triage (an open, merged or closed pull request that closes
 * the issue, a closed issue) have no scenario: they script no agent reply, so B5 has nothing to exercise
 * and the verdict is `inconclusive` for a graph that declares result contracts (docs/design-graph-rehearsal.md §4.7),
 * which the shipped rehearsal suites do not accept. Unit tests, qualification cases and the controller e2e cover them.
 */
function triageScenarios(config: unknown, happy: RehearsalScenario): Record<string, RehearsalScenario> {
  const { owner, repo } = issueRepository(config);
  return {
    "triage-no-pull-request-proceeds": {
      ...happy,
      reads: {
        ...happy.reads,
        ...issueReads(config, {
          timeline: [
            { event: "cross-referenced", createdAt: null, actor: "someone", source: { number: 9, repository: `${owner}/${repo}`, url: `https://github.com/${owner}/${repo}/issues/9`, state: "open", pullRequest: null } },
            { event: "cross-referenced", createdAt: null, actor: "someone", source: { number: 8, repository: `${owner}/${repo}`, url: `https://github.com/${owner}/${repo}/pull/8`, state: "closed", pullRequest: { merged: true, headRef: null, title: "Fix another issue", closes: [`${owner}/${repo}#${REHEARSAL_ISSUE.number + 1}`.toLowerCase()] } } },
          ],
        }),
      },
      expect: { ...happy.expect, receipts: [TRIAGE_STAGE, FIX_STAGE, REVIEW_STAGE, INTEGRATE_STAGE], path: [TRIAGE_STAGE, FIX_STAGE, REVIEW_STAGE, INTEGRATE_STAGE], executorCalls: { "graphloom.github/list-issue-timeline": 1, "graphloom.github/list-issue-closing-pulls": 1, "graphloom.github/list-pulls": 1 } },
    },
  };
}

/** Every scenario of `rehearsal` with the issue reads, under any reads the scenario records itself, and Triage's scenarios. */
function withIssueReads(rehearsal: GraphRehearsal, config: unknown): GraphRehearsal {
  const reads = issueReads(config);
  const scenarios = Object.fromEntries(
    Object.entries(rehearsal.scenarios).map(([name, scenario]) => [
      name,
      // The independent reader of the delivered change finds the issue's one item met unless a scenario records its own answer.
      { ...scenario, reads: { ...reads, ...scenario.reads }, results: { [ACCEPTANCE_CONTRACT]: ACCEPTANCE_MET, ...scenario.results } },
    ]),
  );
  return { scenarios: { ...scenarios, ...triageScenarios(config, scenarios.happy!) } };
}
