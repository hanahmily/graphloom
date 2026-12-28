// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { assertRunView, assertValidationInput, evidenceOriginOf, graphEvidence, isGraphOwn, type EvidenceRecord } from "./index.js";

const rec = (ref: string, origin?: EvidenceRecord["origin"]): EvidenceRecord => ({ ref, kind: "other", generation: 1, ...(origin !== undefined ? { origin } : {}) });
const records = [
  rec("graph", { by: "graph", dispatchKey: "implementer" }),
  rec("supervisor", { by: "supervisor", dispatchKey: "work:graphloom.coding-agent/run" }),
  rec("operator", { by: "operator" }),
  rec("old"),
];

describe("evidence origin helpers", () => {
  it("names the origin, unknown when a record has none", () => {
    expect(records.map(evidenceOriginOf)).toEqual(["graph", "supervisor", "operator", "unknown"]);
  });

  it("calls a record the graph's own only when its origin says so", () => {
    expect(records.filter(isGraphOwn).map((r) => r.ref)).toEqual(["graph"]);
  });

  it("keeps the graph's records and, by default, those of an older state", () => {
    expect(graphEvidence(records).map((r) => r.ref)).toEqual(["graph", "old"]);
    expect(graphEvidence(records, { unknown: "drop" }).map((r) => r.ref)).toEqual(["graph"]);
    expect(graphEvidence([])).toEqual([]);
  });
});

describe("origin on the wire", () => {
  const input = (evidence: unknown[]) => ({ requirementId: "r", statement: "s", evidence });

  it("accepts a record with a known origin and one without", () => {
    expect(() => assertValidationInput(input(records))).not.toThrow();
  });

  it("refuses an origin that names no known producer or a non-string dispatch key", () => {
    expect(() => assertValidationInput(input([{ ...rec("a"), origin: { by: "plugin" } }]))).toThrow(/origin\.by/);
    expect(() => assertValidationInput(input([{ ...rec("a"), origin: { by: "graph", dispatchKey: 3 } }]))).toThrow(/dispatchKey/);
    expect(() => assertValidationInput(input([{ ...rec("a"), origin: "graph" }]))).toThrow();
  });

  it("checks the origin of a run view's evidence too", () => {
    const view = (evidence: unknown[]) => ({ runId: "r", task: {}, current: {}, receipts: [], evidence, outstanding: [], budgets: {}, validatorBindings: [], generation: 1 });
    expect(() => assertRunView(view([{ ...rec("a"), origin: { by: "nobody" } }]))).toThrow(/origin\.by/);
  });
});
