// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import type { EvidenceRecord, ValidationResult, Validator } from "@graphloom/sdk";
import { QUALIFICATION_CASES, parseProfile, qualifyValidators, validatorById } from "../src/index.js";
import { HAPPY_WORLD, evidenceOf, fullEvidence, inspectEvidence, recordEvidence, runOf, type Run } from "../src/samples.js";
import { maintenanceOf } from "../src/observations.js";

const REPORT_ONLY = { name: "hub-janitor", apply: false };
const APPLYING = { name: "hub-janitor", apply: true };

const evaluate = (id: string, evidence: EvidenceRecord[], config: unknown): ValidationResult =>
  validatorById(id)!.evaluate({ requirementId: id, statement: "s", evidence, config }) as ValidationResult;

const reportOnly = runOf(HAPPY_WORLD, parseProfile(REPORT_ONLY));
const applying = runOf(HAPPY_WORLD, parseProfile(APPLYING));

describe("qualification cases", () => {
  it("cover positive and negative cases for every validator", () => {
    for (const id of ["observations-complete", "plan-recorded", "apply-matches-plan", "report"]) {
      const cases = QUALIFICATION_CASES.filter((c) => c.validatorId === id);
      expect(cases.some((c) => c.expected === "passed"), `${id} positive`).toBe(true);
      expect(cases.some((c) => c.expected === "failed"), `${id} negative`).toBe(true);
      expect(cases.some((c) => c.expected === "inconclusive"), `${id} inconclusive`).toBe(true);
    }
  });

  it("are all met by the shipped validators", () => {
    const report = qualifyValidators(validatorById);
    expect(report.candidateMismatches).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it("reject a validator that passes everything, and the shipped validators reproduce its defect as a baseline", () => {
    const lax = (id: string): Validator | undefined => (validatorById(id) === undefined ? undefined : { evaluate: () => ({ status: "passed", reason: "lax" }) });
    const report = qualifyValidators(lax);
    expect(report.ok).toBe(false);
    expect(report.candidateMismatches.length).toBeGreaterThan(10);
    const repair = qualifyValidators(validatorById, lax);
    expect(repair.ok).toBe(true);
    expect(repair.baselineMismatches.length).toBeGreaterThan(10);
  });

  it("reject a validator that fails everything", () => {
    expect(qualifyValidators(() => ({ evaluate: () => ({ status: "failed", reason: "strict" }) })).ok).toBe(false);
  });

  it("require a baseline to reproduce a defect", () => {
    expect(qualifyValidators(validatorById, validatorById).ok).toBe(false);
  });
});

describe("observations-complete", () => {
  it("names what is still needed", () => {
    const partial = inspectEvidence(runOf(HAPPY_WORLD).payloads.slice(0, 5));
    expect(evaluate("observations-complete", partial, REPORT_ONLY)).toMatchObject({ status: "inconclusive", reason: expect.stringContaining("still needs canceled") });
    const noPreview = inspectEvidence(runOf(HAPPY_WORLD).payloads.slice(0, 10));
    expect(evaluate("observations-complete", noPreview, REPORT_ONLY)).toMatchObject({ status: "inconclusive", reason: expect.stringContaining("still needs purge-preview-1") });
  });
  it("reads only this package's executors' evidence for its stage", () => {
    const stray: EvidenceRecord = { ref: "x", kind: "other", payload: { hubMaintenance: { operation: "hub-health" }, producer: { stageId: "housekeeping", executorId: "some.other/executor" } } };
    expect(evaluate("observations-complete", [stray], REPORT_ONLY).status).toBe("inconclusive");
  });
});

describe("plan-recorded", () => {
  it("names the first thing that differs", () => {
    const tampered = fullEvidence(reportOnly).map((e) => {
      const m = maintenanceOf(e);
      return m?.payload["label"] === "plan" ? recordEvidence("plan", { ...(m.payload["data"] as object), purge: [] }) : e;
    });
    const result = evaluate("plan-recorded", tampered, REPORT_ONLY);
    expect(result.status).toBe("failed");
    expect(result.reason).toContain("first difference: purge");
  });

  it("recomputes under the profile in the task config: a plan made under another profile does not stand", () => {
    const other = parseProfile({ name: "x", history: { archiveSucceededAfterDays: 2 } });
    const evidence = fullEvidence(runOf(HAPPY_WORLD, other));
    expect(evaluate("plan-recorded", evidence, { name: "x", history: { archiveSucceededAfterDays: 2 } }).status).toBe("passed");
    expect(evaluate("plan-recorded", evidence, REPORT_ONLY).status).not.toBe("passed");
  });

  it("is not satisfied by an earlier record once a later plan record differs", () => {
    const evidence = [...fullEvidence(reportOnly), recordEvidence("plan", { findings: [], archive: [], purge: [], dockerRemove: [], notes: [], candidates: {} })];
    expect(evaluate("plan-recorded", evidence, REPORT_ONLY).status).toBe("failed");
  });
});

describe("apply-matches-plan", () => {
  const evidenceWith = (run: Run, change: (w: Record<string, unknown>[]) => void): EvidenceRecord[] => {
    const writes = run.writes.map((w) => structuredClone(w));
    change(writes);
    return fullEvidence({ ...run, writes });
  };

  it("fails on a write job when the profile is report-only", () => {
    const evidence = [...fullEvidence(reportOnly), evidenceOf("housekeeping", "hub-archive", applying.writes[1]!)];
    const result = evaluate("apply-matches-plan", evidence, REPORT_ONLY);
    expect(result).toMatchObject({ status: "failed", reason: "the profile is report-only, but 1 write job(s) ran" });
  });

  it("counts a write the supervisor ran: a host effect is one whoever ran it, so a report-only profile still fails on it", () => {
    const write = { ...evidenceOf("housekeeping", "hub-archive", applying.writes[1]!), origin: { by: "supervisor" as const, dispatchKey: "check:graphloom.command/run" } };
    const result = evaluate("apply-matches-plan", [...fullEvidence(reportOnly), write], REPORT_ONLY);
    expect(result).toMatchObject({ status: "failed", reason: "the profile is report-only, but 1 write job(s) ran" });
  });

  it("fails when an executor acted on an id outside the plan", () => {
    const evidence = evidenceWith(applying, (w) => void (w[1]!["acted"] = [...(w[1]!["acted"] as string[]), "s-extra"]));
    expect(evaluate("apply-matches-plan", evidence, APPLYING).reason).toContain("acted on s-extra, which is not in the plan");
  });

  it("fails when a planned item has no outcome", () => {
    const evidence = evidenceWith(applying, (w) => {
      const counts = w[0]!["counts"] as Record<string, number>;
      counts["removed"] = 0;
      w[0]!["acted"] = [];
      w[0]!["items"] = [];
    });
    expect(evaluate("apply-matches-plan", evidence, APPLYING).reason).toMatch(/0 outcome\(s\) counted for 2 planned item\(s\)/);
  });

  it("accepts cut item rows when the counts and the acted list are whole", () => {
    const evidence = evidenceWith(applying, (w) => {
      w[1]!["items"] = (w[1]!["items"] as unknown[]).slice(0, 3);
      w[1]!["truncated"] = { items: { total: 7, shown: 3, omitted: 4 } };
    });
    expect(evaluate("apply-matches-plan", evidence, APPLYING).status).toBe("passed");
  });

  it("fails on cut rows that do not leave the counts whole", () => {
    const evidence = evidenceWith(applying, (w) => {
      w[1]!["items"] = (w[1]!["items"] as unknown[]).slice(0, 3);
    });
    expect(evaluate("apply-matches-plan", evidence, APPLYING).status).toBe("failed");
  });

  it("is inconclusive until every batch has a result", () => {
    const evidence = fullEvidence(applying).filter((e) => maintenanceOf(e)?.payload["operation"] !== "hub-purge");
    expect(evaluate("apply-matches-plan", evidence, APPLYING)).toMatchObject({ status: "inconclusive", reason: "2 of 3 planned batch(es) have a result" });
  });
});

describe("report", () => {
  it("fails on a report whose numbers differ from the evidence, naming the key", () => {
    const evidence = fullEvidence(reportOnly).map((e) => {
      const m = maintenanceOf(e);
      return m?.payload["label"] === "report" ? recordEvidence("report", { ...(m.payload["data"] as object), headline: "all is well" }) : e;
    });
    const result = evaluate("report", evidence, REPORT_ONLY);
    expect(result.status).toBe("failed");
    expect(result.reason).toContain("first difference: headline");
  });

  it("fails on a report over the record's bound", () => {
    const evidence = fullEvidence(reportOnly).map((e) => {
      const m = maintenanceOf(e);
      return m?.payload["label"] === "report" ? recordEvidence("report", { ...(m.payload["data"] as object), padding: "x".repeat(12_000) }) : e;
    });
    expect(evaluate("report", evidence, REPORT_ONLY).reason).toMatch(/over the 11500 a record carries/);
  });
});
