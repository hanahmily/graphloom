// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { assertWireRequest, assertWireResponse, LoopReplyError, validateLoopManifest, validateLoopReply, WireValidationError } from "./index.js";

const limits = { maxReadsPerRound: 8, maxCandidates: 500 };
const cand = (key: string, extra: object = {}) => ({ key, taskArgs: [], ...extra });
const read = (id: string, extra: object = {}) => ({ id, executor: "x/list", input: {}, ...extra });

describe("validateLoopReply", () => {
  it("accepts each of the three reply shapes", () => {
    expect(validateLoopReply({ refused: "no" }, limits)).toEqual({ refused: "no" });
    expect(validateLoopReply({ reads: [read("a")] }, limits)).toEqual({ reads: [read("a")] });
    const c = { candidates: [cand("k:1#a/b@c.d_e-f", { observedState: "s", taskArgs: ["x"] }), cand("k2", { exclusive: "merge", group: "pr:o/r#1" })] };
    expect(validateLoopReply(c, limits)).toEqual(c);
    expect(validateLoopReply({ candidates: [] }, limits)).toEqual({ candidates: [] });
  });

  it("accepts skipped subjects with their reasons beside candidates", () => {
    const reply = { candidates: [cand("a")], skipped: [{ key: "b", reason: "blocked by #20 (open)" }, { key: "c", reason: "r".repeat(512) }] };
    expect(validateLoopReply(reply, limits)).toEqual(reply);
    expect(validateLoopReply({ candidates: [], skipped: [] }, limits)).toEqual({ candidates: [], skipped: [] });
    expect(() => validateLoopReply({ candidates: [], skipped: Array.from({ length: 500 }, (_, i) => ({ key: `k${i}`, reason: "x" })) }, limits)).not.toThrow();
  });

  it("accepts up to 20 notices beside candidates", () => {
    const reply = { candidates: [], notices: [{ id: "github:o/r#7@step-1", text: "o/r#7 waits – https://example.com/7" }, { id: "b", text: "x".repeat(1000) }] };
    expect(validateLoopReply(reply, limits)).toEqual(reply);
    expect(() => validateLoopReply({ candidates: [], notices: Array.from({ length: 20 }, (_, i) => ({ id: `n${i}`, text: "x" })) }, limits)).not.toThrow();
  });

  const refusals: Array<[string, unknown, RegExp]> = [
    ["not an object", [], /must be an object/],
    ["null", null, /must be an object/],
    ["extra reply property", { candidates: [], more: 1 }, /unknown property "more"/],
    ["none of the three", {}, /must have one of/],
    ["refused and candidates", { refused: "a", candidates: [] }, /exactly one of/],
    ["reads and candidates", { reads: [], candidates: [] }, /exactly one of/],
    ["notices without candidates", { reads: [], notices: [] }, /notices is allowed only beside candidates/],
    ["notices that are no list", { candidates: [], notices: {} }, /notices must be an array/],
    ["too many notices", { candidates: [], notices: Array.from({ length: 21 }, (_, i) => ({ id: `n${i}`, text: "x" })) }, /more than 20/],
    ["a notice with more", { candidates: [], notices: [{ id: "a", text: "x", severity: "info" }] }, /unknown property "severity"/],
    ["a notice id twice", { candidates: [], notices: [{ id: "a", text: "x" }, { id: "a", text: "y" }] }, /duplicate notice id/],
    ["a notice id over its length", { candidates: [], notices: [{ id: "a".repeat(201), text: "x" }] }, /id must be 1 to 200/],
    ["a blank notice", { candidates: [], notices: [{ id: "a", text: " " }] }, /text must be a string of 1 to 1000/],
    ["a notice text over its length", { candidates: [], notices: [{ id: "a", text: "x".repeat(1001) }] }, /1 to 1000/],
    ...(["a\nb", "\u001b[2Jx", "a\u0085b", "a\u2028b", "a\u202eb", "a\ud800"].map((text): [string, unknown, RegExp] => [`a notice text with ${JSON.stringify(text)}`, { candidates: [], notices: [{ id: "a", text }] }, /single line with no control or formatting character/])),
    ["empty refused", { refused: "" }, /refused must be a non-empty string/],
    ["extra candidate property", { candidates: [cand("a", { extra: 1 })] }, /unknown property "extra"/],
    ["extra read property", { reads: [read("a", { extra: 1 })] }, /unknown property "extra"/],
    ["key with a space", { candidates: [cand("a b")] }, /key must be 1 to 200/],
    ["empty key", { candidates: [cand("")] }, /key must be 1 to 200/],
    ["key too long", { candidates: [cand("a".repeat(201))] }, /key must be 1 to 200/],
    ["non-string key", { candidates: [{ key: 3, taskArgs: [] }] }, /key must be 1 to 200/],
    ["duplicate keys", { candidates: [cand("a"), cand("a")] }, /duplicate candidate key/],
    ["duplicate read ids", { reads: [read("a"), read("a")] }, /duplicate read id/],
    ["17 task args", { candidates: [cand("a", { taskArgs: Array(17).fill("x") })] }, /more than 16/],
    ["long task arg", { candidates: [cand("a", { taskArgs: ["x".repeat(513)] })] }, /longer than 512/],
    ["non-string task arg", { candidates: [cand("a", { taskArgs: [1] })] }, /array of strings/],
    ["missing task args", { candidates: [{ key: "a" }] }, /array of strings/],
    ["bad observedState", { candidates: [cand("a", { observedState: 1 })] }, /observedState/],
    ["bad exclusive", { candidates: [cand("a", { exclusive: "" })] }, /exclusive/],
    ["bad group", { candidates: [cand("a", { group: "" })] }, /group/],
    ["group with a space", { candidates: [cand("a", { group: "a b" })] }, /group/],
    ["9 reads", { reads: Array.from({ length: 9 }, (_, i) => read(`r${i}`)) }, /more than 8/],
    ["501 candidates", { candidates: Array.from({ length: 501 }, (_, i) => cand(`k${i}`)) }, /more than 500/],
    ["read without executor", { reads: [{ id: "a", input: {} }] }, /executor/],
    ["read input not an object", { reads: [read("a", { input: [] })] }, /input must be an object/],
    ["reads not an array", { reads: {} }, /reads must be an array/],
    ["NUL in refused", { refused: "a\0b" }, /refused must not contain a NUL/],
    ["newline in refused", { refused: "a\nb" }, /refused must be a single line/],
    ["carriage return in refused", { refused: "a\rb" }, /single line/],
    ["NUL in read id", { reads: [read("a\0")] }, /id must not contain a NUL/],
    ["skipped without candidates", { reads: [], skipped: [] }, /skipped is allowed only beside candidates/],
    ["skipped alone", { skipped: [] }, /must have one of/],
    ["skipped not an array", { candidates: [], skipped: {} }, /skipped must be an array/],
    ["501 skipped", { candidates: [], skipped: Array.from({ length: 501 }, (_, i) => ({ key: `k${i}`, reason: "x" })) }, /skipped has more than 500/],
    ["skipped with a bad key", { candidates: [], skipped: [{ key: "a b", reason: "x" }] }, /skipped\[0\]: key must be/],
    ["skipped twice", { candidates: [], skipped: [{ key: "a", reason: "x" }, { key: "a", reason: "y" }] }, /duplicate skipped key/],
    ["skipped and a candidate", { candidates: [cand("a")], skipped: [{ key: "a", reason: "x" }] }, /also a candidate/],
    ["skipped without a reason", { candidates: [], skipped: [{ key: "a" }] }, /reason must be a string of 1 to 512/],
    ["skipped with an empty reason", { candidates: [], skipped: [{ key: "a", reason: "" }] }, /reason must be a string/],
    ["skipped with a long reason", { candidates: [], skipped: [{ key: "a", reason: "x".repeat(513) }] }, /reason must be a string/],
    ["skipped with a two-line reason", { candidates: [], skipped: [{ key: "a", reason: "a\nb" }] }, /reason must be a single line/],
    ["skipped with an extra property", { candidates: [], skipped: [{ key: "a", reason: "x", more: 1 }] }, /unknown property "more"/],
    ["NUL in executor", { reads: [read("a", { executor: "x\0y" })] }, /executor must not contain a NUL/],
  ];
  it.each(refusals)("refuses %s", (_name, reply, rule) => {
    expect(() => validateLoopReply(reply, limits)).toThrow(LoopReplyError);
    expect(() => validateLoopReply(reply, limits)).toThrow(rule);
  });

  it("accepts a 200-character key and a 200-character read id", () => {
    const key = "k".repeat(200);
    expect(validateLoopReply({ candidates: [cand(key)] }, limits)).toEqual({ candidates: [cand(key)] });
    expect(() => validateLoopReply({ reads: [read("r".repeat(200))] }, limits)).not.toThrow();
  });

  it("allows exactly the limits", () => {
    expect(() => validateLoopReply({ reads: Array.from({ length: 8 }, (_, i) => read(`r${i}`)) }, limits)).not.toThrow();
    expect(() => validateLoopReply({ candidates: Array.from({ length: 500 }, (_, i) => cand(`k${i}`, { taskArgs: Array(16).fill("x".repeat(512)) })) }, limits)).not.toThrow();
  });
});

describe("validateLoopManifest", () => {
  it("accepts a protocol and a list of reads, none or up to 16", () => {
    expect(validateLoopManifest({ protocol: 1, reads: [] })).toEqual({ protocol: 1, reads: [] });
    expect(validateLoopManifest({ protocol: 1, reads: ["a/list", "b/get"] })).toEqual({ protocol: 1, reads: ["a/list", "b/get"] });
    expect(() => validateLoopManifest({ protocol: 1, reads: Array.from({ length: 16 }, (_, i) => `x/${i}`) })).not.toThrow();
    expect(() => validateLoopManifest({ protocol: 1, reads: ["x".repeat(200)] })).not.toThrow();
  });

  it("leaves an unsupported protocol level to the caller", () => {
    expect(validateLoopManifest({ protocol: 2, reads: [] }).protocol).toBe(2);
  });

  const refusals: Array<[string, unknown, RegExp]> = [
    ["not an object", [], /must be an object/],
    ["null", null, /must be an object/],
    ["an unknown property", { protocol: 1, reads: [], extra: 1 }, /unknown property "extra"/],
    ["no protocol", { reads: [] }, /protocol must be a positive integer/],
    ["a string protocol", { protocol: "1", reads: [] }, /protocol must be/],
    ["a fractional protocol", { protocol: 1.5, reads: [] }, /protocol must be/],
    ["no reads", { protocol: 1 }, /reads must be an array/],
    ["too many reads", { protocol: 1, reads: Array.from({ length: 17 }, (_, i) => `x/${i}`) }, /more than 16/],
    ["a duplicate", { protocol: 1, reads: ["a", "a"] }, /twice/],
    ["an empty id", { protocol: 1, reads: [""] }, /reads\[0\]/],
    ["a long id", { protocol: 1, reads: ["x".repeat(201)] }, /1 to 200/],
    ["whitespace", { protocol: 1, reads: ["a b"] }, /no whitespace/],
    ["a newline", { protocol: 1, reads: ["a\nb"] }, /no whitespace/],
    ["a non-string", { protocol: 1, reads: [3] }, /reads\[0\]/],
  ];
  it.each(refusals)("refuses %s", (_name, value, message) => {
    expect(() => validateLoopManifest(value)).toThrow(LoopReplyError);
    expect(() => validateLoopManifest(value)).toThrow(message);
  });
});

describe("the loop_candidates wire messages", () => {
  const envelope = { protocolVersion: 1, runId: "r", operationId: "o", generation: 1, expectedStateRevision: 0, activeVersion: "v" };
  const input = { protocol: 1, profile: {}, now: "2026-01-01T00:00:00.000Z", round: 0, results: [] };

  it("accepts a request and a response, with or without a reply", () => {
    expect(() => assertWireRequest({ ...envelope, kind: "loop_candidates", input })).not.toThrow();
    expect(() => assertWireResponse({ ...envelope, kind: "loop_candidates_ok" })).not.toThrow();
    expect(() => assertWireResponse({ ...envelope, kind: "loop_candidates_ok", reply: { candidates: [] } })).not.toThrow();
  });

  it("refuses a request without results", () => {
    expect(() => assertWireRequest({ ...envelope, kind: "loop_candidates", input: { protocol: 1 } })).toThrow(WireValidationError);
  });
});
