// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { advancePullRequest } from "../src/graph.js";
import { REHEARSAL_REQUEST_NO_REPORT } from "../src/rehearsal.js";
import { validatorById } from "../src/validators.js";
import { root, simulate } from "./support.js";

// The supervisor-evidence harness is the repository's testkit; a bundle copied alone (a repair qualification's tree) has none beside it.
const harness = existsSync(path.join(root, "..", "review-kit")) ? await import("@graphloom/testkit/supervisor-evidence") : undefined;

// What a supervisor's recovery produces (#539): a work job returning a job's result schema, a check it composed, a rerun
// of a check; after the graph's own evidence and in its place, with the origin the controller stamps and without it.
// Every state the graph's decide step and its validators ran on in a simulated run is read again with it added and
// substituted: the graph ignores it or asks its own job again, never takes it for its own, never ends or hands over because of it.
describe.skipIf(harness === undefined)("supervisor evidence (#539)", () => {
  // The kit's readers tell a record's author by the origin the controller stamps; a record without one (a state from before
  // origins) is read as it was, so the variants without an origin are not asserted here (`decideReadsSessions: false`).
  // A supervisor's recheck of a graph check is the controller's own rerun of it: its output stands in the graph's.
  const exempt = (variant: { kind: string; mode: string }): string | undefined =>
    variant.kind === "recheck" && variant.mode === "replaced" ? "a supervisor's recheck of a graph check is the controller's own rerun of it" : undefined;

  for (const scenarioName of ["report", "intake-review", "report-corrections", "untested-feature", "no-report"]) {
    it(`the decide step and the validators are not moved by it: ${scenarioName}`, () => {
      const capture: NonNullable<Parameters<typeof simulate>[0]>["capture"] = { views: [], validations: [] };
      simulate({ scenarioName, capture, ...(scenarioName === "no-report" ? { request: REHEARSAL_REQUEST_NO_REPORT } : {}) });
      expect(capture.views.length).toBeGreaterThan(20);
      const report = harness!.checkCapturedReads(capture, { advance: advancePullRequest, validatorById }, { exempt, decideReadsSessions: false });
      expect(report.checked).toBeGreaterThan(100);
      expect([...new Set(report.violations.map((v) => v.replace(/^(view|validation) \d+ /, "$1 ").slice(0, 260)))]).toEqual([]);
    });
  }
});
