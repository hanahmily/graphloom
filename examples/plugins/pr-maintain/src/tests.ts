// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The pull request's own regression tests (docs/design-pr-maintain.md §7): the tests its changed test files add, each
 * run again on the rebased change through the runner the issue-fix profile selects for it by its file and its name
 * (kit/runners/select.ts, the same selection issue-fix's RED and GREEN use, wrappers included). A test is named here
 * only where its runner's kind can name it from the added lines alone: a Go test function (`func TestX(t *testing.T)`),
 * or a vitest test declared at the top of its file (`it("…")`, `test("…")` with no enclosing `describe`, whose full name
 * is then its own). Any other test is covered by the profile's command tiers, which run whole.
 */
import type { Profile as FixProfile } from "./kit/fixprofile.js";
import { isTestPath } from "./kit/fixprofile.js";
import type { RegressionTestRef } from "./kit/runners/index.js";
import { MAX_TESTS } from "./constants.js";

export interface PullTest {
  path: string;
  name: string;
  ref: RegressionTestRef;
}

const GO_TEST = /^\+func (Test[A-Za-z0-9_]*)\(\s*[A-Za-z_][A-Za-z0-9_]*\s+\*testing\.T\s*\)/;
const VITEST_TOP = /^\+(?:it|test)(?:\.only)?\(\s*(["'`])((?:(?!\1)[^\\]|\\.)+)\1/;

/** The test names the added lines of `path` declare, for the runner kind the profile selects for that file. */
function namesIn(kind: string, lines: string): string[] {
  const out: string[] = [];
  for (const line of lines.split("\n")) {
    const m = kind === "go-test" ? GO_TEST.exec(line) : kind === "vitest" ? VITEST_TOP.exec(line) : null;
    if (m === null) continue;
    const name = kind === "go-test" ? m[1]! : m[2]!;
    if (name !== "" && !name.includes("${") && !out.includes(name)) out.push(name);
  }
  return out;
}

/**
 * The pull request's regression tests, from the lines its changed test files add (`pr-apply`'s report): at most
 * {@link MAX_TESTS}, in path order, each with the reference its selected runner runs. A test no runner of the profile
 * selects is left out (the profile cannot run it), as is one whose selected kind cannot be named from its lines.
 */
export function pullTests(profile: FixProfile, added: ReadonlyArray<{ path: string; lines: string }>): PullTest[] {
  const out: PullTest[] = [];
  for (const file of [...added].sort((a, b) => a.path.localeCompare(b.path))) {
    if (!isTestPath(profile, file.path)) continue;
    for (const kind of profile.runner.kinds) {
      for (const name of namesIn(kind.id, file.lines)) {
        const ref = profile.runner.ref(file.path, name);
        const entry = profile.runner.select({ ...ref, file: file.path });
        if (entry === undefined || entry.kind.id !== kind.id) continue;
        if (out.some((t) => t.path === file.path && t.name === name)) continue;
        out.push({ path: file.path, name, ref });
        if (out.length >= MAX_TESTS) return out;
      }
    }
  }
  return out;
}
