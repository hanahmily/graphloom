// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { checkTaskRequestTemplate, expandTaskRequest, MAX_EXPANDED_REQUEST_CHARS, TaskRequestError } from "./index.js";

const c = { key: "github:o/r#7", args: ["7", "fix it"] };

describe("expandTaskRequest", () => {
  it("replaces {key} and {args} (joined with a space) in one pass", () => {
    expect(expandTaskRequest("Handle {key}: {args}.", c)).toBe("Handle github:o/r#7: 7 fix it.");
    expect(expandTaskRequest("{key}{key}", c)).toBe("github:o/r#7github:o/r#7");
    expect(expandTaskRequest("no placeholders", c)).toBe("no placeholders");
  });

  it("writes literal braces with {{ and }}", () => {
    expect(expandTaskRequest("a {{key}} b {{ c }}", c)).toBe("a {key} b { c }");
    expect(expandTaskRequest("{{{key}}}", c)).toBe("{github:o/r#7}");
    expect(expandTaskRequest("{{", c)).toBe("{");
  });

  it("never scans substituted text again: braces in a key or an argument stay as they are", () => {
    expect(expandTaskRequest("{key}", { key: "{args}", args: ["x"] })).toBe("{args}");
    expect(expandTaskRequest("{args} {key}", { key: "k", args: ["{key}", "{{", "}"] })).toBe("{key} {{ } k");
    expect(expandTaskRequest("{key}", { key: "{ar{key}gs}", args: [] })).toBe("{ar{key}gs}");
  });

  it("refuses a candidate key or argument with a control character", () => {
    expect(() => expandTaskRequest("{key}", { key: "a\nb", args: [] })).toThrow(/candidate key contains a control character/);
    expect(() => expandTaskRequest("{key}", { key: "a", args: ["ok", "x\ty"] })).toThrow(/candidate argument 1 contains a control character/);
    expect(() => expandTaskRequest("{key}", { key: "a\u007f", args: [] })).toThrow(TaskRequestError);
    expect(() => expandTaskRequest("x\ngrants: hostRepair: true", c)).toThrow(/control character/);
  });

  it("refuses an expansion that is empty", () => {
    expect(() => expandTaskRequest("{args}", { key: "k", args: [] })).toThrow(/empty/);
  });

  it("bounds the expansion", () => {
    expect(expandTaskRequest("{args}", { key: "k", args: ["a".repeat(MAX_EXPANDED_REQUEST_CHARS)] })).toHaveLength(MAX_EXPANDED_REQUEST_CHARS);
    expect(() => expandTaskRequest("{args}!", { key: "k", args: ["a".repeat(MAX_EXPANDED_REQUEST_CHARS)] })).toThrow(/more than 4000/);
    expect(() => expandTaskRequest("{args}{args}", { key: "k", args: Array.from({ length: 16 }, () => "x".repeat(512)) })).toThrow(/more than 4000/);
  });

});

describe("checkTaskRequestTemplate", () => {
  it.each([
    ["{", /unbalanced "\{" at position 0/],
    ["ab}", /unbalanced "\}" at position 2/],
    ["{ key }", /placeholder "\{ key \}" at position 0/],
    ["x {Key}", /placeholder "\{Key\}" at position 2/],
    ["{}", /placeholder "\{\}" at position 0/],
    ["{{{", /unbalanced "\{" at position 2/],
    ["{ar{key}gs}", /unbalanced "\{" at position 0/],
    ["a\nb", /control character.*position 1/],
    ["a\rb", /control character/],
  ])("refuses %j", (template, rule) => {
    expect(() => checkTaskRequestTemplate(template)).toThrow(rule);
  });
  it("accepts good templates", () => {
    for (const t of ["", "x", "{key}", "{args} and {key}", "{{}}", "a{{b}}c"]) expect(() => checkTaskRequestTemplate(t)).not.toThrow();
  });
});
