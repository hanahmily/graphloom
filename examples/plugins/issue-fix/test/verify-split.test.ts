// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { ProfileError, shippedProfile } from "../src/index.js";
import { DEFAULT_VERIFICATION_CONCURRENCY, splitInOrder, taggedFindings, verificationConcurrency, verificationTag } from "../src/verify-split.js";

const BANYANDB = shippedProfile("banyandb");

describe("splitting findings over verification jobs", () => {
  it("cuts consecutive groups, the earlier taking the extra, never an empty one", () => {
    expect(splitInOrder(["a", "b", "c", "d"], 3)).toEqual([["a", "b"], ["c"], ["d"]]);
    expect(splitInOrder(["a", "b", "c", "d", "e"], 2)).toEqual([["a", "b", "c"], ["d", "e"]]);
    expect(splitInOrder(["a", "b"], 8)).toEqual([["a"], ["b"]]);
    expect(splitInOrder(["a"], 3)).toEqual([["a"]]);
    expect(splitInOrder(["a", "b", "c"], 1)).toEqual([["a", "b", "c"]]);
  });

  it("depends on the findings and the count alone", () => {
    const ids = Array.from({ length: 11 }, (_, i) => `F${i + 1}`);
    expect(splitInOrder(ids, 3)).toEqual(splitInOrder([...ids], 3));
    expect(splitInOrder(ids, 3).flat()).toEqual(ids);
  });

  it("names the findings a job was given in its tag, and reads an untagged run as given them all", () => {
    expect(verificationTag(["F1", "F3"])).toBe("verify:F1,F3");
    expect(taggedFindings("verify:F1,F3")).toEqual(["F1", "F3"]);
    expect(verificationTag(["F1", "F2", "F3", "F5"])).toBe("verify:F1-F3,F5");
    expect(taggedFindings("verify:F1-F3,F5")).toEqual(["F1", "F2", "F3", "F5"]);
    // A long run of consecutive findings stays well inside a tag's bound.
    const many = Array.from({ length: 400 }, (_, i) => `F${i + 1}`);
    expect(verificationTag(many)).toBe("verify:F1-F400");
    expect(taggedFindings(verificationTag(many))).toEqual(many);
    expect(taggedFindings(undefined)).toBeUndefined();
    expect(taggedFindings("something-else")).toBeUndefined();
  });

  it("reads verification.concurrency from the profile: default 3, 1 to 8", () => {
    expect(verificationConcurrency(BANYANDB)).toBe(DEFAULT_VERIFICATION_CONCURRENCY);
    const with_ = (verification: unknown) => ({ ...(BANYANDB as object), verification });
    expect(verificationConcurrency(with_({ concurrency: 1 }))).toBe(1);
    expect(verificationConcurrency(with_({ concurrency: 8 }))).toBe(8);
    expect(verificationConcurrency(with_({}))).toBe(DEFAULT_VERIFICATION_CONCURRENCY);
    for (const bad of [0, 9, 1.5, "3", null]) expect(() => verificationConcurrency(with_({ concurrency: bad }))).toThrow(ProfileError);
    expect(() => verificationConcurrency(with_("x"))).toThrow(ProfileError);
  });
});
