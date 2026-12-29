// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import type { Validator } from "@graphloom/sdk";
import { QUALIFICATION_CASES, qualifyValidators, validatorById } from "../src/index.js";

describe("validator qualification", () => {
  it("passes every case with the shipped validators and covers each of the four", () => {
    const report = qualifyValidators(validatorById);
    expect(report.candidateMismatches).toEqual([]);
    expect(report.ok).toBe(true);
    for (const id of ["window-listed", "excerpts-recorded", "clusters-recorded", "summary-recorded"]) {
      const cases = QUALIFICATION_CASES.filter((c) => c.validatorId === id);
      expect(cases.some((c) => c.expected === "passed")).toBe(true);
      expect(cases.some((c) => c.expected !== "passed")).toBe(true);
    }
  });

  it("catches a validator that accepts anything, and requires the old version to reproduce a defect", () => {
    const lenient = (id: string): Validator | undefined => (validatorById(id) === undefined ? undefined : { evaluate: () => ({ status: "passed", reason: "ok" }) });
    const bad = qualifyValidators(lenient);
    expect(bad.ok).toBe(false);
    expect(bad.candidateMismatches.length).toBeGreaterThan(5);
    // A repair candidate that is right, against a baseline that is wrong: qualifies. Against a right baseline: no defect reproduced.
    expect(qualifyValidators(validatorById, lenient).ok).toBe(true);
    expect(qualifyValidators(validatorById, validatorById).ok).toBe(false);
  });

  it("reports a validator that throws or is missing as a mismatch, not a crash", () => {
    const throwing = (id: string): Validator | undefined => (id === "window-listed" ? { evaluate: () => { throw new Error("boom"); } } : validatorById(id));
    expect(qualifyValidators(throwing).candidateMismatches.join("\n")).toContain("a throw (boom)");
    expect(qualifyValidators(() => undefined).candidateMismatches.length).toBe(QUALIFICATION_CASES.length);
  });
});
