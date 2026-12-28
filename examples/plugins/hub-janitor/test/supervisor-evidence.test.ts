// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { EvidenceRecord, RunView, ValidationInput } from "@graphloom/sdk";
import { WRITE_OPERATIONS } from "../src/constants.js";
import { advanceJanitor, parseProfile, validatorById } from "../src/index.js";
import { HAPPY_WORLD, fullEvidence, runOf } from "../src/samples.js";
import { scenarioOf } from "../src/rehearsal.js";
import { drive, type Reads } from "./driver.js";

// The supervisor-evidence harness is the repository's testkit; a bundle copied alone (a repair qualification's tree) has none beside it.
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const harness = existsSync(path.join(root, "..", "review-kit")) ? await import("@graphloom/testkit/supervisor-evidence") : undefined;

const REPORT_ONLY = { name: "hub-janitor", apply: false };
const APPLYING = { name: "hub-janitor", apply: true };
const VALIDATORS = ["observations-complete", "plan-recorded", "apply-matches-plan", "report"];

// The janitor runs no model, so recovery's evidence here is a check it composed, or a rerun of one of the janitor's
// executor jobs (a read, a write), after the janitor's own and in its place (#539). Every state the janitor's decide step
// and its four validators ran on is read again with it: the janitor ignores it and never ends or hands over because of it.
describe.skipIf(harness === undefined)("supervisor evidence (#539)", () => {
  // A supervisor's rerun of a read is the same fact the janitor's read gave: where it replaces, it stands in. A supervisor's
  // rerun of a write is a second host effect, whoever ran it: the janitor counts it (`loadApplied` asks for every write) and
  // says the writes went beyond the plan, which is the right answer, not the supervisor's evidence taken for its own.
  const wrote = (evidence: EvidenceRecord[]): boolean => evidence.some((e) => WRITE_OPERATIONS.some((op) => JSON.stringify(e.payload).includes(`"operation":"${op}"`)));
  const exempt = (variant: { kind: string; mode: string }, reader: { validatorId: string; input: ValidationInput } | { view: RunView }): string | undefined => {
    if (variant.kind !== "recheck") return undefined;
    if (variant.mode === "replaced") return "a supervisor's rerun of an executor read is the same fact the janitor's read gave";
    const evidence = "view" in reader ? reader.view.evidence : reader.input.evidence;
    return wrote(evidence) ? "a supervisor's second write is a host effect beyond the plan: counted" : undefined;
  };

  for (const [name, config] of [["report-only", REPORT_ONLY], ["applying", APPLYING]] as const) {
    it(`the decide step and the validators are not moved by it: ${name}`, () => {
      const run = runOf(HAPPY_WORLD, parseProfile(config));
      const views: RunView[] = [];
      drive({ config, reads: scenarioOf(run).reads as Reads, capture: views });
      const validations = VALIDATORS.map((validatorId) => ({ validatorId, input: { requirementId: validatorId, statement: "s", evidence: fullEvidence(run), config } satisfies ValidationInput }));
      const report = harness!.checkCapturedReads({ views, validations }, { advance: advanceJanitor, validatorById }, { exempt, decideReadsSessions: false });
      expect(report.checked).toBeGreaterThan(50);
      expect([...new Set(report.violations.map((v) => v.replace(/^(view|validation) \d+ /, "$1 ").slice(0, 260)))]).toEqual([]);
    });
  }
});
