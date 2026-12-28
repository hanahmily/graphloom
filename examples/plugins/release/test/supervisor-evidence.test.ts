// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { EvidenceRecord, Receipt, RunView, ValidationInput } from "@graphloom/sdk";
import { CHANGELOG_PATH, VERSION_PATH, advanceRelease, createGraph, validatorById } from "../src/index.js";

// The supervisor-evidence harness is the repository's testkit; a bundle copied alone (a repair qualification's tree) has none beside it.
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const harness = existsSync(path.join(root, "..", "review-kit")) ? await import("@graphloom/testkit/supervisor-evidence") : undefined;

const request = "Release version 1.2.0: record it in VERSION and add a CHANGELOG.md entry for the new export command.";
const ENTRY = "# Changelog\n\n## [Unreleased]\n\n## [1.2.0] - 2026-09-27\n\n### Added\n\n- Export command\n\n## [1.1.0] - 2026-08-01\n\n- Older\n";
const producer = (operationId: string, stageId: string, purpose: string, readOnly: boolean) => ({ operationId, stageId, purpose, readOnly, kind: "agent", executorId: "graphloom.coding-agent/run" });
const written = (ref: string, stageId: string): EvidenceRecord => ({ ref, kind: "other", payload: { codingAgent: { status: "completed", output: {} }, producer: producer(`op-${ref}`, stageId, "work", false) } });
const version: EvidenceRecord = { ref: "f-version", kind: "file", payload: { path: VERSION_PATH, bytes: "1.2.0\n" } };
const changelog: EvidenceRecord = { ref: "f-log", kind: "file", payload: { path: CHANGELOG_PATH, bytes: ENTRY } };
const workspace: EvidenceRecord = { ref: "ws", kind: "workspace", payload: { changedPaths: [CHANGELOG_PATH, VERSION_PATH] } };
const verdict = (v: string): EvidenceRecord => ({ ref: "rev", kind: "review", payload: { verdict: v, summary: "s", producer: producer("op-rev", "review", "review", true) } });
const receipt = (stageId: string, requirementId: string): Receipt => ({ id: `r-${requirementId}`, stageId, requirementId, validatorBinding: { requirementId, validatorId: "v", version: "1" }, candidateFingerprint: "fp", evidenceRefs: [], valid: true });

function view(over: Partial<RunView>): RunView {
  return {
    runId: "run-release", task: { request }, current: { stageId: "bump", attempt: 1 }, receipts: [], evidence: [], outstanding: [],
    budgets: { agentInvocations: 32, jobs: 64, decisions: 128, corrections: 8 }, validatorBindings: createGraph().describe().defaultValidators,
    generation: 1, stateRevision: 1, activeVersion: "release@0.1.0", ...over,
  };
}

// What a supervisor's recovery produces (#539), after release's own evidence and in its place: release ignores it, or asks
// its own job again; never takes it for its own, never ends or hands over because of it.
describe.skipIf(harness === undefined)("supervisor evidence (#539)", () => {
  const exempt = (variant: { kind: string; mode: string }): string | undefined =>
    variant.kind === "recheck" && variant.mode === "replaced" ? "a supervisor's recheck of a graph check is the controller's own rerun of it" : undefined;

  it("the decide step and the validators are not moved by it", () => {
    const evidence = [written("w1", "bump"), version, written("w2", "changelog"), changelog, workspace];
    const receipts = [receipt("bump", "version-file"), receipt("changelog", "changelog-entry"), receipt("changelog", "release-scope")];
    const views: RunView[] = [
      view({ current: { stageId: "changelog", attempt: 1 }, receipts: receipts.slice(0, 1), evidence: evidence.slice(0, 3) }),
      view({ current: { stageId: "review", attempt: 1 }, receipts, evidence }),
      view({ current: { stageId: "review", attempt: 1 }, receipts, evidence: [...evidence, verdict("approved")] }),
      view({ current: { stageId: "review", attempt: 1 }, receipts, evidence: [...evidence, verdict("request_changes")] }),
    ];
    const validations = [
      { validatorId: "semver-file", id: "version-file", evidence: [written("w1", "bump"), version] },
      { validatorId: "changelog-entry", id: "changelog-entry", evidence },
      { validatorId: "release-scope", id: "release-scope", evidence },
      { validatorId: "independent-reviewer", id: "release-review", evidence: [...evidence, verdict("approved")] },
      { validatorId: "independent-reviewer", id: "release-review", evidence: [...evidence, verdict("request_changes")] },
    ].map(({ validatorId, id, evidence: ev }) => ({ validatorId, input: { requirementId: id, statement: "s", evidence: ev } satisfies ValidationInput }));
    for (const { validatorId } of validations) expect(validatorById(validatorId), validatorId).toBeDefined();
    const report = harness!.checkCapturedReads({ views, validations }, { advance: advanceRelease, validatorById }, { exempt, decideReadsSessions: false });
    expect(report.checked).toBeGreaterThan(10);
    expect([...new Set(report.violations.map((v) => v.replace(/^(view|validation) \d+ /, "$1 ").slice(0, 260)))]).toEqual([]);
  });
});
