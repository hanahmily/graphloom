// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * A profile's regression runners and how a test selects one
 * (docs/design-issue-fix-graph.md, "Regression runners"): an ordered list of
 * entries, each a built-in runner with an optional selection (test-file path
 * globs and/or a test-name pattern) and an optional wrapper. A test runs with
 * the first entry whose selection matches it; a test no entry matches cannot
 * be run, which the graph returns as a correction.
 */
import { matchesGeneratedGlob } from "../kit/metrics/generated.js";
import type { RegressionOutcome, RegressionRunner, RegressionTestRef, RunnerId } from "./types.js";

/** One `regression.runners` entry as the profile writes it. */
export interface RunnerEntryData {
  /** The built-in runner kind. */
  runner: RunnerId;
  /** Test-file globs, repository-relative (`**` crosses directories; a glob without a slash also matches the base name). */
  paths?: string[];
  /** A regular expression a test's name matches, such as `^TestIT`. */
  names?: string;
  /**
   * The argv the runner's own argv is appended to: it starts what the test
   * needs, runs the appended command (`"$@"` in a `sh -c` wrapper), keeps its
   * exit status and its report file, and cleans up after itself.
   */
  wrapper?: string[];
  /** How tests of this kind are written here and what they are for, for the agents. */
  convention?: string;
}

/** An entry with its runner resolved. */
export interface RunnerEntry extends RunnerEntryData {
  /** 1-based, in declared order, as messages and assignments number it. */
  readonly index: number;
  readonly kind: RegressionRunner;
}

/** What selection reads from a test: where it lives and its name. */
export interface SelectableTest {
  package?: unknown;
  name?: unknown;
  /** The test's file, when known (a proof test, a reproduction): it selects instead of the package. */
  file?: unknown;
}

/** Whether a decision record's `package` names a Go package directory (`./pkg/x`, `.`), the only form without a file. */
const isPackageDirectory = (p: string): boolean => p === "." || p.startsWith("./");

/**
 * The path a test is selected by. A test file when the test names one (a
 * vitest test, a proof test, a reproduction). A Go test named by its package
 * alone, as a decision record names it, is matched as `<package>/_test.go`:
 * a glob for Go test files (`**\/*_test.go`) or a directory (`internal/**`)
 * selects it; a glob naming one Go file does not.
 */
export function selectionPath(test: SelectableTest): string | undefined {
  const pkg = typeof test.package === "string" ? test.package : undefined;
  const file = typeof test.file === "string" && test.file !== "" ? test.file : undefined;
  if (pkg === undefined) return file;
  if (!isPackageDirectory(pkg)) return pkg;
  const dir = pkg === "." ? "" : pkg.slice(2).replace(/\/+$/, "");
  // A file counts only inside the package it is said to be in.
  if (file !== undefined && file.split("/").slice(0, -1).join("/") === dir) return file;
  return dir === "" ? "_test.go" : `${dir}/_test.go`;
}

/** Whether `entry` selects the test at `path` named `name`. */
export function entrySelects(entry: RunnerEntryData, path: string | undefined, name: string | undefined): boolean {
  if (entry.paths !== undefined && (path === undefined || !matchesGeneratedGlob(entry.paths, path))) return false;
  if (entry.names !== undefined && (name === undefined || !new RegExp(entry.names).test(name))) return false;
  return true;
}

/** An entry's selection as people read it, such as `tests in files matching ui/**\/*.test.ts`. */
export function describeSelection(entry: RunnerEntryData): string {
  const parts = [
    ...(entry.paths !== undefined ? [`in files matching ${entry.paths.map((g) => `\`${g}\``).join(" or ")}`] : []),
    ...(entry.names !== undefined ? [`named to match \`${entry.names}\``] : []),
  ];
  return parts.length > 0 ? `tests ${parts.join(" and ")}` : "any test";
}

/** An entry in one phrase, for a message: `runner 2 (go-test through the wrapper, tests named to match ^TestIT)`. */
export const describeEntry = (e: RunnerEntry): string => `runner ${e.index} (${e.kind.id}${e.wrapper !== undefined ? " through its wrapper" : ""}, ${describeSelection(e)})`;

/**
 * The profile's runners as one runner-like object: every per-test method
 * selects the entry for the test first. It is what `Profile.runner` holds, so
 * every place that builds a regression argv or reads a regression report goes
 * through the same selection.
 */
export interface TestRunners {
  readonly entries: readonly RunnerEntry[];
  /** The distinct runner kinds, in the order their first entries are declared. */
  readonly kinds: readonly RegressionRunner[];
  /** How RED's report shows an assertion failure, for the `reproduces` statement: per kind when there are several. */
  readonly reproducesEvidence: string;
  /** The entry that runs `test`, or undefined when none selects it. */
  select(test: SelectableTest): RunnerEntry | undefined;
  /** The argv that runs exactly `test` with its entry's runner (and wrapper); for a test no entry selects, a command that fails saying so. */
  argv(test: RegressionTestRef): string[];
  /** What the report says about `test`; `not-run` for a test no entry selects. */
  outcome(report: string, test: RegressionTestRef): RegressionOutcome;
  /** The report's own error lines, read by every kind the profile has (each finds only its own report). */
  reportOutput(report: string): string;
  /** Why `test` cannot run: no entry selects it, or its entry's runner cannot run it. */
  testProblems(test: SelectableTest & { focus?: unknown }, isTestPath: (path: string) => boolean): string[];
  label(test: RegressionTestRef): string;
  missingOnGreen(redReport: string | undefined, greenReport: string, test: RegressionTestRef): string[];
  /** The reference a test given by its file (a proof test, a reproduction) runs as: a Go test's package is its file's directory, a vitest test's is its file. */
  ref(path: string, name: string): RegressionTestRef;
}

const NO_RUNNER_SCRIPT = 'echo "$1" >&2; exit 2';

export function testRunners(entries: readonly RunnerEntry[]): TestRunners {
  const kinds = [...new Map(entries.map((e) => [e.kind.id, e.kind])).values()];
  const select = (test: SelectableTest): RunnerEntry | undefined => {
    const name = typeof test.name === "string" ? test.name : undefined;
    const path = selectionPath(test);
    return entries.find((e) => entrySelects(e, path, name));
  };
  const plainLabel = (test: SelectableTest): string => `${JSON.stringify(test.name)}${selectionPath(test) !== undefined ? ` (${selectionPath(test)})` : ""}`;
  const noRunner = (test: SelectableTest): string =>
    `test ${plainLabel(test)} matches no regression runner of the profile, so it cannot be run: ${entries.map((e) => `${describeEntry(e)}`).join("; ")}. Write it where and as one of them selects it`;
  return {
    entries,
    kinds,
    reproducesEvidence: kinds.length === 1 ? kinds[0]!.reproducesEvidence : kinds.map((k) => `for a ${k.id} test, ${k.reproducesEvidence}`).join("; "),
    select,
    argv(test) {
      const e = select(test);
      if (e === undefined) return ["sh", "-c", NO_RUNNER_SCRIPT, "regression", noRunner(test)];
      return [...(e.wrapper ?? []), ...e.kind.argv({ package: test.package, name: test.name, ...(test.focus !== undefined ? { focus: test.focus } : {}) })];
    },
    outcome(report, test) {
      const e = select(test);
      return e === undefined ? "not-run" : e.kind.outcome(report, test);
    },
    reportOutput: (report) =>
      kinds
        .map((k) => k.reportOutput(report))
        .filter((o) => o.trim() !== "")
        .join("\n"),
    testProblems(test, isTestPath) {
      const e = select(test);
      return e === undefined ? [noRunner(test)] : e.kind.testProblems(test, isTestPath);
    },
    label(test) {
      const e = select(test);
      return e === undefined ? test.name : e.kind.label(test);
    },
    missingOnGreen(red, green, test) {
      const e = select(test);
      return e === undefined ? [] : e.kind.missingOnGreen(red, green);
    },
    ref(path, name) {
      const e = select({ file: path, name });
      if (e?.kind.id === "go-test") {
        const dir = path.split("/").slice(0, -1).join("/");
        return { package: dir === "" ? "." : `./${dir}`, name, file: path };
      }
      return { package: path, name };
    },
  };
}
