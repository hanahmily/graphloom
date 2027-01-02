// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { typeRules } from "../src/qaprompts.js";
import { QUESTION_TYPES } from "../src/questions.js";

describe("the rules an answerer is given", () => {
  it("has a rule for every question type but necessity, which has its own assignment", () => {
    for (const type of QUESTION_TYPES) {
      const rules = typeRules([{ type }]);
      if (type === "necessity") expect(rules).toEqual([]);
      else expect(rules).toEqual([expect.stringMatching(new RegExp(`^- ${type}[ :]`))]);
    }
  });

  it("gives each asked type's rule once, and no other", () => {
    const rules = typeRules([{ type: "purpose" }, { type: "test-gap" }, { type: "purpose" }]);
    expect(rules.map((r) => r.split(/[ :]/)[1])).toEqual(["purpose", "test-gap"]);
  });
});
