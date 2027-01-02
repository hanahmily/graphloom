// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The hard checks of a fix's diff (design §3.7): a change that makes a flaky test pass by weakening it is not a fix. Read from the
 * staged diff of the whole change, deterministically; the reviewer judges what these cannot (a blind sleep, a retry, a longer timeout).
 *
 * Hard (the attempt ends unfixed): a test function or spec removed, a skip added to a test, an assertion removed from a test file
 * (more assertion lines removed than added in it). Signals (handed to the reviewer and into the pull request text): a sleep added, a
 * timeout or duration line changed, a retry loop added.
 */
const TESTISH: RegExp[] = [/_test\.go$/, /\.(test|spec)\.[cm]?[jt]sx?$/, /(^|\/)test_[^/]*\.py$/, /_test\.py$/, /(^|\/)tests?\//, /(Test|Tests|IT)\.java$/, /_spec\.rb$/];
const SUPPORT = /(^|\/)(testutil|testutils|testing|testhelpers?)\//;
/** A test file or a helper directory the tests lean on: their assertions count for the guards. */
const isGuardedPath = (p: string): boolean => isTestPath(p) || SUPPORT.test(p);
export const isTestPath = (p: string): boolean => TESTISH.some((r) => r.test(p));

interface FileDiff {
  path: string;
  added: string[];
  removed: string[];
}

export function filesOfDiff(diff: string): FileDiff[] {
  const out: FileDiff[] = [];
  let cur: FileDiff | undefined;
  let hunk = false;
  for (const line of diff.split("\n")) {
    const head = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    if (head !== null) {
      cur = { path: head[2]!, added: [], removed: [] };
      out.push(cur);
      hunk = false;
      continue;
    }
    if (cur === undefined) continue;
    if (line.startsWith("@@")) {
      hunk = true;
      continue;
    }
    // `--- a/x` and `+++ b/x` are headers only before the first hunk; inside one, `-- x` is a removed line.
    if (!hunk && /^(\+\+\+|---)( |$)/.test(line)) continue;
    if (line.startsWith("+")) cur.added.push(line.slice(1));
    else if (line.startsWith("-")) cur.removed.push(line.slice(1));
  }
  return out;
}

/** A skip called on the test's own handle or by Ginkgo: a skip wherever it is added, since a helper can skip the test that called it. */
const HARD_SKIP = /\b(?:t|tb)\.Skip(?:f\(|Now\(\)|\(\s*["`])|\bginkgo\.Skip\(/;
const SKIP = /\b(?:t|b|s|tb)\.Skip(?:f|Now)?\(|\bginkgo\.Skip\(|(?:^|[^.\w])Skip\(|\b(?:XIt|PIt|XDescribe|PDescribe|XContext|PContext|XEntry|PEntry|XSpecify|PSpecify)\(|\b(?:it|test|describe)\.skip\(|@pytest\.mark\.skip|@Disabled\b|@Ignore\b|\bt\.skip\(/;
const ASSERTION = /\b(?:assert|require)\.\w+\(|\bExpect\(|\bEventually\(|\bConsistently\(|\bt\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)\(|\bexpect\(|\bassert\(|\bassert[A-Z]\w*\(|\bself\.assert\w+\(|\bgomega\.\w+/;
const TEST_FUNC = /^func\s+((?:Test|Benchmark|Fuzz)\w*)\s*\(/;
const SPEC = /\b(?:It|Entry|Specify|DescribeTable|it|test)\(\s*["'`]/;
const SLEEP = /\btime\.Sleep\(|\bThread\.sleep\(|\btime\.sleep\(|\bsetTimeout\(|\bsleep\s+\d/;
const DURATION = /\btime\.(?:Nanosecond|Microsecond|Millisecond|Second|Minute|Hour)\b|[Tt]imeout|\bEventually\(|\bConsistently\(/;
const RETRY = /\b[Rr]etry|\bretries\b|\battempts?\b.*\bfor\b|\bfor\b.*\battempts?\b/;

const COMMENT = /^\s*(?:\/\/|#|\/\*|\*)/;
const count = (lines: readonly string[], re: RegExp): number => lines.filter((l) => re.test(l)).length;

/** What makes the change a weakening of the tests: each an ended attempt. Only test files are read; an empty list is a pass. */
export function guardProblems(diff: string): string[] {
  const problems: string[] = [];
  const all = filesOfDiff(diff);
  for (const f of all.filter((x) => !isTestPath(x.path))) {
    const skips = f.added.filter((l) => HARD_SKIP.test(l) && !COMMENT.test(l)).length - f.removed.filter((l) => HARD_SKIP.test(l) && !COMMENT.test(l)).length;
    if (skips > 0) problems.push(`${f.path} adds a skip of the test that calls it`);
  }
  const files = all.filter((f) => isGuardedPath(f.path));
  const addedFuncs = [...new Set(files.flatMap((f) => f.added.flatMap((l) => (TEST_FUNC.exec(l)?.[1] !== undefined ? [TEST_FUNC.exec(l)![1]!] : []))))];
  // An assertion moved into a helper in another file is not lost: the net over the whole change is what counts.
  // Only files the tests lean on credit it: an assertion added in production code is not a moved one.
  const gain = (f: { added: string[]; removed: string[] }): number => Math.max(0, count(f.added, ASSERTION) - count(f.removed, ASSERTION));
  const gained = files.reduce((n, f) => n + gain(f), 0);
  for (const f of files) {
    let spare = gained - gain(f);
    const skips = f.added.filter((l) => SKIP.test(l) && !COMMENT.test(l));
    // A line moved or re-indented is removed and added: only more skips than before are a skip added.
    if (isTestPath(f.path) && skips.length > f.removed.filter((l) => SKIP.test(l) && !COMMENT.test(l)).length) problems.push(`${f.path} adds a skip (${skips[0]!.trim().slice(0, 60)})`);
    const lost = f.removed.flatMap((l) => (TEST_FUNC.exec(l)?.[1] !== undefined && !addedFuncs.includes(TEST_FUNC.exec(l)![1]!) ? [TEST_FUNC.exec(l)![1]!] : []));
    if (lost.length > 0) problems.push(`${f.path} removes the test ${lost[0]}`);
    const specs = count(f.removed, SPEC) - count(f.added, SPEC);
    if (specs > 0) problems.push(`${f.path} removes ${specs} spec(s)`);
    let asserts = count(f.removed, ASSERTION) - count(f.added, ASSERTION);
    asserts -= Math.min(spare, Math.max(0, asserts));
    if (asserts > 0) problems.push(`${f.path} removes ${asserts} assertion(s)`);
  }
  return problems;
}

/** What the graph noticed that may hide a flake instead of fixing it: the reviewer must judge each (any file, not only tests). */
export function guardSignals(diff: string): string[] {
  const signals: string[] = [];
  for (const f of filesOfDiff(diff)) {
    const sleeps = count(f.added, SLEEP);
    if (sleeps > 0) signals.push(`${f.path} adds ${sleeps} sleep(s)`);
    const changed = count(f.added, DURATION) > 0 && count(f.removed, DURATION) > 0;
    if (changed) signals.push(`${f.path} changes a timeout or duration line`);
    if (count(f.added, RETRY) > count(f.removed, RETRY)) signals.push(`${f.path} adds a retry`);
  }
  return signals.slice(0, 8);
}
