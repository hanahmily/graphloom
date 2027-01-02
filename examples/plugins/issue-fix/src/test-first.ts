// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Behavioral review findings are fixed test-first (docs/design-issue-fix-graph.md,
 * "Test-first fixes of behavioral findings"): before Fix changes code for a
 * confirmed blocking finding the verifier judged behavioral, the implementer
 * returns a test that the graph runs on the reviewed change with only that
 * test added, where it must fail by assertion; the fix then carries the same
 * bytes, which must pass. An implementer that cannot produce a failing test
 * reports its attempt instead, and the finding goes to the arbiter. Pure
 * functions of evidence: the reproduction result (`finding-reproduction-v1`),
 * its checks and their judgement, read alike by the ledger, the graph and the
 * code review validator.
 */
import { checkoutWriteDigest, checkoutWritePathProblem, MAX_CHECKOUT_WRITE_BYTES, MAX_CHECKOUT_WRITE_FILES, type EvidenceRecord, type JobSpec } from "@graphloom/sdk";
import { diffLines, READ_ONLY_TOOLS, type ChangeDiff } from "./change-diff.js";
import { COMMAND, FIX_STAGE } from "./constants.js";
import { agentRuns, commandRuns, latestFile, producer, ranArgv, type AgentRun, type CommandRun } from "./evidence.js";
import { formatOutcome } from "./format.js";
import { describeFormatters, formattersFor, isTestPath, type Profile } from "./profile.js";
import { clip } from "./review-common.js";
import { asFindingId, noRunnerProblem, proofProblem, proofTestRef } from "./rulings.js";

export const REPRODUCTION_CONTRACT = "finding-reproduction-v1";

/** A regression test as the reproduction returns it: a new test file, the test's name as the runner selects it, and the whole file. */
export interface FindingTest {
  path: string;
  name: string;
  content: string;
}

export type ReproductionOutcome = "reproduced" | "cannot-reproduce";

/** One finding's answer in `finding-reproduction-v1`. */
export interface ReproductionEntry {
  /** The finding, as the ledger names it (`F<n>`). */
  finding: string;
  outcome: ReproductionOutcome;
  /** The test: for `cannot-reproduce`, the one it tried (empty strings when none). */
  test: FindingTest;
  /** What the implementer tried; for `reproduced`, what the test shows. */
  attempt: string;
  /** What it observed when it ran the test itself. */
  observed: string;
}

const str = { type: "string" };
const strict = (properties: Record<string, unknown>) => ({ type: "object", additionalProperties: false, required: Object.keys(properties), properties });

/** `finding-reproduction-v1`: every property required, none extra. */
export const REPRODUCTION_SCHEMA = JSON.stringify(
  strict({
    reproductions: {
      type: "array",
      items: strict({
        finding: str,
        outcome: { type: "string", enum: ["reproduced", "cannot-reproduce"] },
        test: strict({ path: str, name: str, content: str }),
        attempt: str,
        observed: str,
      }),
    },
  }),
);

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}
const text = (v: unknown): string => (typeof v === "string" ? v : "");

/** The reproduction's entries, or why it cannot be read. A finding answered twice keeps its first answer. */
export function parseReproduction(output: unknown): { entries: ReproductionEntry[] } | { problem: string } {
  const list = object(output)?.reproductions;
  if (!Array.isArray(list)) return { problem: "the reproduction returned no reproductions" };
  const entries: ReproductionEntry[] = [];
  for (const raw of list) {
    const o = object(raw);
    if (o === undefined) continue;
    const outcome = o.outcome === "reproduced" ? "reproduced" : o.outcome === "cannot-reproduce" ? "cannot-reproduce" : undefined;
    const finding = asFindingId(text(o.finding));
    if (outcome === undefined || !/^F\d+$/.test(finding) || entries.some((e) => e.finding === finding)) continue;
    const t = object(o.test) ?? {};
    entries.push({ finding, outcome, test: { path: text(t.path).trim(), name: text(t.name).trim(), content: text(t.content) }, attempt: text(o.attempt).trim(), observed: text(o.observed).trim() });
  }
  return { entries };
}

/** The implementer's reproduction runs: Fix's read-only `verify` agent jobs, oldest first. */
export const reproductionRuns = (evidence: EvidenceRecord[]): AgentRun[] => agentRuns(evidence, FIX_STAGE, "verify");

/** Why a test cannot be added to the reviewed change as it stands, or undefined: a new file at a test path, not one the change touches. */
export function testProblem(profile: Profile, t: FindingTest, changed: readonly string[]): string | undefined {
  if (t.name === "") return "it names no test";
  if (t.content.trim() === "") return "its file has no content";
  const pathProblem = checkoutWritePathProblem(t.path);
  if (pathProblem !== undefined) return `its path: ${pathProblem}`;
  if (!isTestPath(profile, t.path)) return `${t.path} is not a test path of this repository (${profile.testPaths.suffixes.join(", ")})`;
  if (profile.runner.select({ file: t.path, name: t.name }) === undefined) return noRunnerProblem(profile, t);
  if (changed.includes(t.path)) return `the change already touches ${t.path}; a regression test goes to a new file`;
  if (Buffer.byteLength(t.content, "utf8") > MAX_CHECKOUT_WRITE_BYTES) return `its file is larger than ${MAX_CHECKOUT_WRITE_BYTES} bytes`;
  return undefined;
}

/**
 * A test that ran with others in one checkout (`findingTestBatchJob`) has the command id `finding-test-<issue>`; one
 * that ran alone, and every run recorded before 0.49.0, has `finding-test`.
 */
const BATCH_ID_PREFIX = `${COMMAND.findingTest}-`;
const inBatch = (run: CommandRun): boolean => run.command.id.startsWith(BATCH_ID_PREFIX);
const findingTestRuns = (evidence: EvidenceRecord[]): CommandRun[] => commandRuns(evidence).filter((r) => r.command.id === COMMAND.findingTest || inBatch(r));

/** Every run of the test in a checkout of the reviewed change with its bytes added, alone or with other findings' test files, after the record at `after`. */
function redRuns(evidence: EvidenceRecord[], profile: Profile, t: FindingTest, digest: string, after: number): CommandRun[] {
  const wanted = checkoutWriteDigest(t.content);
  const argv = findingTestArgv(profile, t);
  const index = new Map(evidence.map((e, i) => [e.ref, i]));
  return findingTestRuns(evidence).filter((r) => {
    if ((index.get(r.record.ref) ?? -1) <= after || r.record.candidateDigest !== digest) return false;
    if (producer(r.record)?.stageId !== FIX_STAGE || r.checkout?.from !== "candidate" || r.checkout.phase !== "run" || r.checkout.reverted === true) return false;
    const written = r.checkout.written ?? [];
    const others = inBatch(r) ? written.every((w) => isTestPath(profile, w.path)) : written.length === 1;
    return others && written.some((w) => w.path === t.path && w.digest === wanted) && ranArgv(r, argv);
  });
}

/** Every run of the test on the change `digest` as it is, alone or in a batch. */
function greenRuns(evidence: EvidenceRecord[], profile: Profile, t: FindingTest, digest: string): CommandRun[] {
  const argv = findingTestArgv(profile, t);
  return findingTestRuns(evidence).filter(
    (r) => r.record.candidateDigest === digest && r.checkout?.from === "candidate" && r.checkout.phase === "run" && r.checkout.reverted !== true && (r.checkout.written ?? []).length === 0 && ranArgv(r, argv),
  );
}

/**
 * The failing half: the test's newest run on the reviewed change `digest` with exactly its bytes added, after the
 * record at `after`. A batched run counts only as a clean proof (it failed by assertion): anything else may be a
 * neighbour's doing (a file that does not build, a file changed by an earlier test), so the test runs alone first.
 */
export const redRun = (evidence: EvidenceRecord[], profile: Profile, t: FindingTest, digest: string, after: number): CommandRun | undefined =>
  redRuns(evidence, profile, t, digest, after)
    .filter((r) => !inBatch(r) || redProblem(profile, t, r) === undefined)
    .at(-1);

/**
 * The passing half: the test's newest run on the change `digest` as it is, the test part of it. A batched run counts
 * when it passed clean or failed clean by assertion; after any other (a timeout, files changed) the test runs alone.
 */
export const greenRun = (evidence: EvidenceRecord[], profile: Profile, t: FindingTest, digest: string): CommandRun | undefined =>
  greenRuns(evidence, profile, t, digest)
    .filter((r) => !inBatch(r) || (["pass", "fail"] as const).some((expect) => proofProblem(profile, { ...t, expect }, r) === undefined))
    .at(-1);

/** Whether a batch already ran the test there: on the reviewed change after the record at `redAfter`, or, without it, on the change as it is. */
export const ranInBatch = (evidence: EvidenceRecord[], profile: Profile, t: FindingTest, digest: string, redAfter?: number): boolean =>
  (redAfter !== undefined ? redRuns(evidence, profile, t, digest, redAfter) : greenRuns(evidence, profile, t, digest)).some(inBatch);

/** The runner's argv for a finding's regression test. */
export const findingTestArgv = (profile: Profile, t: Pick<FindingTest, "path" | "name">): string[] => profile.runner.argv(proofTestRef(profile, t));

/**
 * The argv of an approved version's failing half: the runner's, through `sh` with the finding as the shell's `$0`, so
 * the run names the finding whose fix it reverted (two findings may share a test file, and only that finding's patch
 * proves its own approval).
 */
export const pinRedArgv = (profile: Profile, t: Pick<FindingTest, "path" | "name">, finding: string): string[] => ["sh", "-c", '"$@"', `graphloom-pin-${finding}`, ...findingTestArgv(profile, t)];

/**
 * A finding-test run in a checkout of the change with a revert patch applied and nothing added: the failing half of
 * an operator-approved version of a pinned regression test (pin-conflict.ts), whose file is the change's own.
 */
export function pinRedRun(record: EvidenceRecord): CommandRun | undefined {
  const run = commandRuns([record], COMMAND.findingTest)[0];
  if (run === undefined || record.candidateDigest === undefined) return undefined;
  const c = run.checkout;
  return c?.from === "candidate" && c.phase === "run" && c.reverted === true && (c.written ?? []).length === 0 ? run : undefined;
}

/**
 * Why an approved version of a pinned test (its file's `bytes` on the run's candidate) is not proven by `run`, or
 * undefined: the version differs from the pinned bytes, the revert patch touched no test file, and the test failed by
 * assertion with the finding's fix reverted.
 */
export function pinRedProblem(profile: Profile, t: FindingTest, finding: string, bytes: string, run: CommandRun): string | undefined {
  if (checkoutWriteDigest(bytes) === checkoutWriteDigest(t.content)) return `the change's version of ${t.path} is still the pinned one; there is no other version to take`;
  const tests = (run.checkout?.revertedPaths ?? []).filter((p) => isTestPath(profile, p));
  if (tests.length > 0) return `the revert patch for ${finding} touches test file(s) ${tests.join(", ")}; it must undo only the fix in production code`;
  return proofProblem(profile, { ...t, expect: "fail" }, run, { what: "regression test", on: `the change with ${finding}'s fix reverted` });
}

/** The failing half of an approved version of finding `finding`'s (`F<n>`) test: the runner on it in a prepared checkout of the change with that finding's fix reverted. */
export function pinRedJob(profile: Profile, t: FindingTest, finding: string, revertPatch: string): JobSpec {
  return {
    stageId: FIX_STAGE,
    kind: "command",
    purpose: "check",
    readOnly: true,
    instruction: `Regression test ${t.name} with ${finding}'s fix reverted`,
    checkout: { from: "candidate", revertPatch },
    input: { commands: [{ id: COMMAND.findingTest, argv: pinRedArgv(profile, t, finding), timeoutMs: profile.regressionTimeoutMs }] },
  };
}

/** Why the failing half does not hold, or undefined when the test failed by assertion on the reviewed change. */
export const redProblem = (profile: Profile, t: FindingTest, run: CommandRun | undefined): string | undefined =>
  proofProblem(profile, { ...t, expect: "fail" }, run, { what: "regression test", on: "the reviewed change with only the test added" });

/**
 * Where the passing half stands on a change: the test file to observe, contents to format before the pin can be
 * compared (format.ts), the test to run, a problem (`differs` when the file's bytes are not the pinned ones), or it holds.
 */
export type RegressionState =
  | { kind: "observe" }
  | { kind: "format"; contents: string[] }
  | { kind: "run" }
  | { kind: "problem"; problem: string; differs?: boolean }
  | { kind: "holds"; ref: string };

/**
 * Whether a regression test holds on the change `digest`: its file is part of
 * the change with the bytes that failed (observed), and the test ran there and
 * passed clean. With a formatter for the file (the profile's `format`), a
 * difference the formatter removes from both is not a difference: only tokens
 * and values are pinned. Without one the bytes must match exactly.
 */
export function regressionState(evidence: EvidenceRecord[], profile: Profile, t: FindingTest, digest: string): RegressionState {
  const file = latestFile(evidence, t.path, digest);
  if (file === undefined) return { kind: "observe" };
  if (file.record.fingerprint === "missing" || file.bytes === "") {
    return { kind: "problem", differs: true, problem: `the regression test file ${t.path} must be part of the change with exactly the bytes that failed on the reviewed change; it is missing` };
  }
  if (checkoutWriteDigest(file.bytes) !== checkoutWriteDigest(t.content)) {
    const pin = pinComparison(evidence, profile, t, file.bytes, digest);
    if (pin !== undefined) return pin;
  }
  const run = greenRun(evidence, profile, t, digest);
  if (run === undefined) return { kind: "run" };
  const problem = proofProblem(profile, { ...t, expect: "pass" }, run, { what: "regression test", on: "the change" });
  return problem === undefined ? { kind: "holds", ref: run.record.ref } : { kind: "problem", problem };
}

/**
 * A pinned test whose file differs from the pin: undefined when the profile's formatter leaves both the same (the
 * difference is formatting only), contents still to format, or the problem, which says what the implementer can do.
 */
function pinComparison(evidence: EvidenceRecord[], profile: Profile, t: FindingTest, bytes: string, digest: string): RegressionState | undefined {
  const formatters = formattersFor(profile, t.path);
  if (formatters.length === 0) {
    return {
      kind: "problem",
      differs: true,
      problem: `the regression test file ${t.path} must be part of the change with exactly the bytes that failed on the reviewed change; it is different. The profile declares no formatter for it (\`format\`), so even a whitespace change counts: restore the pinned bytes`,
    };
  }
  const pinned = formatOutcome(evidence, profile, t.path, t.content, digest);
  const current = formatOutcome(evidence, profile, t.path, bytes, digest);
  const pending = [...(pinned.kind === "pending" ? [t.content] : []), ...(current.kind === "pending" ? [bytes] : [])];
  if (pending.length > 0) return { kind: "format", contents: pending };
  const failed = [pinned, current].find((o): o is { kind: "failed"; why: string } => o.kind === "failed");
  if (failed !== undefined) {
    return { kind: "problem", differs: true, problem: `the regression test file ${t.path} differs from the bytes that failed on the reviewed change, and the formatter could not compare them (${failed.why}): restore the pinned bytes, or format them only` };
  }
  const a = pinned.kind === "formatted" ? pinned.text : t.content;
  const b = current.kind === "formatted" ? current.text : bytes;
  if (a === b) return undefined;
  return {
    kind: "problem",
    differs: true,
    problem: `the regression test file ${t.path} differs from the bytes that failed on the reviewed change beyond formatting: ${describeFormatters(formatters)} leaves the two different (first at line ${firstDifferentLine(a, b)}). Only formatting may change; restore its tokens and values`,
  };
}

/** The first line, from 1, where two texts differ. */
function firstDifferentLine(a: string, b: string): number {
  const x = a.split("\n");
  const y = b.split("\n");
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i += 1) if (x[i] !== y[i]) return i + 1;
  return n;
}

/** A regression test's job: the runner on the named test in a prepared checkout of the candidate, with the test added (`red`) or as the change has it. */
export function findingTestJob(profile: Profile, t: FindingTest, red: boolean): JobSpec {
  return {
    stageId: FIX_STAGE,
    kind: "command",
    purpose: "check",
    readOnly: true,
    instruction: `Regression test ${t.name}${red ? " on the reviewed change" : ""}`,
    checkout: red ? { from: "candidate", write: [{ path: t.path, content: t.content }] } : { from: "candidate" },
    input: { commands: [{ id: COMMAND.findingTest, argv: profile.runner.argv(proofTestRef(profile, t)), timeoutMs: profile.regressionTimeoutMs }] },
  };
}

/** A finding's regression test waiting for a run, with the issue (`I<n>`) it is for. */
export interface WaitingTest {
  id: string;
  test: FindingTest;
}

/** The tag of a batch's job: its failure (a checkout that could not take one test's file) is not any one test's. */
export const TEST_BATCH_TAG = "finding-test-batch";
/** Commands per job: the command executor takes 16, and a checkout adds at most `MAX_CHECKOUT_WRITE_FILES` files. */
const MAX_TEST_BATCH = Math.min(16, MAX_CHECKOUT_WRITE_FILES);
/** The longest a batch may run if every test in it times out (each keeps the profile's own regression timeout). */
const MAX_TEST_BATCH_MS = 4 * 60 * 60_000;

/**
 * The next waiting tests that can share one checkout, in order, at least one. A test that runs the same command as an
 * earlier one, or (`red`) whose file is at or under an earlier one's path, waits for a later job.
 */
export function testBatch(profile: Profile, waiting: readonly WaitingTest[], red: boolean): WaitingTest[] {
  const limit = Math.max(1, Math.min(MAX_TEST_BATCH, Math.floor(MAX_TEST_BATCH_MS / profile.regressionTimeoutMs)));
  const command = (w: WaitingTest) => JSON.stringify(findingTestArgv(profile, w.test));
  const clash = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  const batch: WaitingTest[] = [];
  for (const w of waiting) {
    if (batch.length === limit) break;
    if (!batch.some((o) => command(o) === command(w) || (red && clash(o.test.path, w.test.path)))) batch.push(w);
  }
  return batch;
}

/**
 * Several findings' regression tests in one prepared checkout of the candidate, one command each: with exactly their
 * files added (`red`), or as the change has them. A failing test does not stop the next, and each has its own report
 * and timeout; files one leaves changed are recorded on every later one's run too. One test is `findingTestJob`'s.
 */
export function findingTestBatchJob(profile: Profile, batch: readonly WaitingTest[], red: boolean): JobSpec {
  if (batch.length === 1) return findingTestJob(profile, batch[0]!.test, red);
  return {
    stageId: FIX_STAGE,
    kind: "command",
    purpose: "check",
    readOnly: true,
    tag: TEST_BATCH_TAG,
    instruction: `Regression tests of ${batch.map((w) => w.id).join(", ")}${red ? " on the reviewed change" : ""}`,
    checkout: red ? { from: "candidate", write: batch.map((w) => ({ path: w.test.path, content: w.test.content })) } : { from: "candidate" },
    input: {
      commands: batch.map((w) => ({ id: `${BATCH_ID_PREFIX}${w.id}`, argv: findingTestArgv(profile, w.test), timeoutMs: profile.regressionTimeoutMs })),
      continueOnFailure: true,
    },
  };
}

/** The reproduction's assignment: a failing test for each finding, or the attempt when there is none. */
export function reproductionInstruction(
  profile: Profile,
  args: {
    findings: Array<{ id: string; text: string }>;
    changed: readonly string[];
    problems?: string[];
    /** The exact change, as a file. */
    diff?: ChangeDiff;
    /** The run's context (run-context.ts `contextPart`), its test rules among it; for a continued session too. */
    context: readonly string[];
    /** A fresh session's hand-off (handoff.ts) and the decision record the change follows, which a continued session already holds. */
    handoff?: string[];
    record?: string;
  },
): string {
  const dirs = profile.testPaths.directories ?? [];
  return [
    ...(args.handoff ?? []),
    ...args.context,
    "",
    ...(args.record !== undefined ? ["The decision record the change follows:", args.record, ""] : []),
    ...(args.problems !== undefined && args.problems.length > 0 ? ["Your last reproduction could not be used:", ...args.problems.map((p) => `- ${p}`), ""] : []),
    "Code review confirmed the findings below in the change in this worktree, each with an independent verifier's witness, and judged them behavioral: about what the code does at run time. They are fixed test-first. Before any code changes, write for each finding a test that fails on the change as it is now, the change the code reviewer reviewed, and will pass once the finding is fixed.",
    "",
    `Do not modify any file in the worktree; this job is read-only. Return each test's whole file in your result. ${READ_ONLY_TOOLS} The controller runs the test: it adds your file, byte for byte, to a clean checkout of the reviewed change and runs the test with the regression runner, and the test must fail by assertion, not by a build error, a panic or a timeout. A test that passes there does not reproduce the finding. Your fix then adds the same file unchanged, and the test must pass on it.`,
    ...(profile.lint !== undefined ? ["Before it runs the test, the controller runs the repository's formatter and linter on your file and keeps what they fix. A file with findings left is returned to you with the linter's output: no linter exception, in the file or in the linter's configuration, unless the repository's own tests use the same one."] : []),
    "The expected value must come from the issue, its discussion or the code's documented contract, never from the current code's output.",
    "",
    "Findings:",
    ...args.findings.map((f) => `- ${f.text}`),
    "",
    ...(args.changed.length > 0 ? ["The files the change touches (a regression test goes to a new file, not one of these):", ...args.changed.map((p) => `- ${p}`), ""] : []),
    ...(args.diff !== undefined ? [...diffLines(args.diff, "report `cannot-reproduce` and name in `observed` what could not be read"), ""] : []),
    `Test files in this repository end in ${profile.testPaths.suffixes.join(", ")}${dirs.length > 0 ? ` or live under ${dirs.join(", ")}` : ""}. The controller runs your test by its file (a Go test by the file's directory, its package) and its name.`,
    "",
    `Your result, \`${REPRODUCTION_CONTRACT}\`: \`reproductions\`, one entry for every finding listed, each with:`,
    "- `finding`: its id as listed (I<n>).",
    "- `outcome`: `reproduced`, or `cannot-reproduce` when you could not write a test that fails on the current code.",
    "- `test`: `{path, name, content}`: a new test file at a test path that does not exist yet, the test's name as the regression runner selects it, and the whole file. For `cannot-reproduce`, the test you tried (empty strings when you wrote none).",
    "- `attempt`: for `reproduced`, what the test shows in a sentence; for `cannot-reproduce`, what you tried.",
    "- `observed`: the assertion you expect to fail and the value the current code gives there, read from the code (you did not run it); for `cannot-reproduce`, why it could not fail, from what you found in the code.",
    "",
    "Report `cannot-reproduce` honestly rather than a test that does not fail: the finding then goes to an independent arbiter, which may run its own proof tests, and you change no code for it unless the ruling goes against the change.",
  ].join("\n");
}

/** A test in one phrase, for a note, a feedback line or the pull request. */
export const describeTest = (t: Pick<FindingTest, "path" | "name">): string => `\`${t.name}\` in \`${t.path}\``;

/** A test's whole file for an assignment, fenced. */
export const testFile = (t: FindingTest): string => `\`\`\`\n${t.content.replace(/\n$/, "")}\n\`\`\``;

/** An attempt that did not reproduce a finding, in one line. */
export function describeAttempt(u: { attempt: string; test?: Pick<FindingTest, "path" | "name">; observed: string }): string {
  return `${u.attempt !== "" ? clip(u.attempt, 600) : "no attempt described"}${u.test !== undefined ? ` (test ${describeTest(u.test)})` : ""}; observed: ${clip(u.observed || "nothing reported", 600)}`;
}
