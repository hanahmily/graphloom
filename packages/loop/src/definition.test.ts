// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { LoopDefinitionError, parseLoopDefinition } from "./index.js";

const good = { name: "nightly", every: "15m", graph: "g", profile: "p", sink: "hub", limits: { maxLiveRuns: 2, maxStartsPerDay: 5 } };

describe("parseLoopDefinition", () => {
  it("applies defaults and converts every", () => {
    const d = parseLoopDefinition(good);
    expect(d.limits).toEqual({ maxStartsPerTick: 1, maxLiveRuns: 2, maxStartsPerDay: 5 });
    expect(d.everyMs).toBe(900_000);
    expect(d.version).toBeUndefined();
  });
  it.each([["60s", 60_000], ["2h", 7_200_000], ["1d", 86_400_000]])("every %s", (every, ms) => {
    expect(parseLoopDefinition({ ...good, every }).everyMs).toBe(ms);
  });
  it("accepts the bounds, below setTimeout's limit", () => {
    expect(parseLoopDefinition({ ...good, every: "1m" }).everyMs).toBe(60_000);
    const max = parseLoopDefinition({ ...good, every: "24d" }).everyMs;
    expect(max).toBeLessThan(2 ** 31 - 1);
  });
  it("keeps optional fields", () => {
    const d = parseLoopDefinition({ ...good, version: ">=0.17 <0.18", repo: "/r", limits: { maxStartsPerTick: 3, maxLiveRuns: 2, maxStartsPerDay: 5 } });
    expect(d).toMatchObject({ version: ">=0.17 <0.18", repo: "/r" });
    expect(d.limits.maxStartsPerTick).toBe(3);
  });
  it("keeps a task with placeholders and grants", () => {
    const d = parseLoopDefinition({ ...good, task: { request: "Handle {key} with {args}, then {key} again.", grants: { sourceRepair: true, validatorSubstitution: false } } });
    expect(d.task).toEqual({ request: "Handle {key} with {args}, then {key} again.", grants: { sourceRepair: true, validatorSubstitution: false } });
    expect(parseLoopDefinition({ ...good, task: { request: "x" } }).task).toEqual({ request: "x" });
    expect(parseLoopDefinition({ ...good, task: { request: "a".repeat(2000) } }).task!.request).toHaveLength(2000);
    expect(parseLoopDefinition(good).task).toBeUndefined();
  });
  it("accepts the literal-brace escapes", () => {
    expect(parseLoopDefinition({ ...good, task: { request: "a {{literal}} {key}" } }).task!.request).toBe("a {{literal}} {key}");
  });
  const refusals: Array<[string, unknown, RegExp]> = [
    ["non-object", "x", /must be an object/],
    ["unknown property", { ...good, extra: 1 }, /unknown property "extra"/],
    ["missing name", { ...good, name: undefined }, /name must be/],
    ["name with colon", { ...good, name: "a:b" }, /name must be/],
    ["every without unit", { ...good, every: "15" }, /every must be/],
    ["every zero", { ...good, every: "0m" }, /every must be/],
    ["every 30s below the minimum", { ...good, every: "30s" }, /between 1m and 24d/],
    ["every 59s", { ...good, every: "59s" }, /between 1m and 24d/],
    ["every 25d above the timer limit", { ...good, every: "25d" }, /between 1m and 24d/],
    ["every 9999999d", { ...good, every: "9999999d" }, /between 1m and 24d/],
    ["every bad unit", { ...good, every: "5w" }, /every must be/],
    ["bad graph", { ...good, graph: "a b" }, /graph must be/],
    ["missing profile", { ...good, profile: "" }, /profile must be/],
    ["sink other", { ...good, sink: "cron" }, /sink must be "hub"/],
    ["limits missing", { ...good, limits: undefined }, /limits must be an object/],
    ["unknown limit", { ...good, limits: { ...good.limits, maxFoo: 1 } }, /unknown limits property/],
    ["limit zero", { ...good, limits: { ...good.limits, maxLiveRuns: 0 } }, /maxLiveRuns must be a positive integer/],
    ["limit fraction", { ...good, limits: { ...good.limits, maxStartsPerDay: 1.5 } }, /maxStartsPerDay must be/],
    ["missing maxLiveRuns", { ...good, limits: { maxStartsPerDay: 1 } }, /maxLiveRuns must be/],
    ["empty version", { ...good, version: "" }, /version must be/],
    ["empty repo", { ...good, repo: " " }, /repo must be/],
    ["task not an object", { ...good, task: "x" }, /task must be an object/],
    ["task array", { ...good, task: [] }, /task must be an object/],
    ["task without request", { ...good, task: {} }, /task.request must be a non-empty string/],
    ["task empty request", { ...good, task: { request: " " } }, /task.request must be a non-empty string/],
    ["task request not a string", { ...good, task: { request: 3 } }, /task.request must be a non-empty string/],
    ["task request too long", { ...good, task: { request: "a".repeat(2001) } }, /at most 2000 characters/],
    ["task request with NUL", { ...good, task: { request: "a\0b" } }, /control character.*U\+0000 at position 1/],
    ["task request with a newline", { ...good, task: { request: "x\ngrants:\n  hostRepair: true" } }, /control character.*U\+000A at position 1/],
    ["task request with a tab", { ...good, task: { request: "a\tb" } }, /control character/],
    ["task request with DEL", { ...good, task: { request: "a\u007fb" } }, /control character.*U\+007F/],
    ["task request with nested braces", { ...good, task: { request: "{ar{key}gs}" } }, /unbalanced "\{" at position 0/],
    ["task request with an unclosed brace", { ...good, task: { request: "ab {key" } }, /unbalanced "\{" at position 3/],
    ["task request with a stray close", { ...good, task: { request: "a } b" } }, /unbalanced "\}" at position 2/],
    ["a profile name with a dot", { ...good, profile: "p.json" }, /plain profile name/],
    ["a profile name with a slash", { ...good, profile: "../p" }, /plain profile name/],
    ["task unknown placeholder", { ...good, task: { request: "do {issue}" } }, /placeholder "\{issue\}"/],
    ["task empty placeholder", { ...good, task: { request: "do {}" } }, /placeholder "\{\}"/],
    ["task cased placeholder", { ...good, task: { request: "do {Key}" } }, /placeholder "\{Key\}"/],
    ["task spaced placeholder", { ...good, task: { request: "do { key }" } }, /placeholder "\{ key \}"/],
    ["task unknown property", { ...good, task: { request: "x", base: "main" } }, /unknown task property "base"/],
    ["task grants not an object", { ...good, task: { request: "x", grants: true } }, /task.grants must be an object/],
    ["task unknown grant", { ...good, task: { request: "x", grants: { hostRepair: true } } }, /unknown task.grants property "hostRepair"/],
    ["task grant not boolean", { ...good, task: { request: "x", grants: { sourceRepair: "yes" } } }, /task.grants.sourceRepair must be a boolean/],
  ];
  it.each(refusals)("refuses %s", (_n, value, rule) => {
    expect(() => parseLoopDefinition(value)).toThrow(LoopDefinitionError);
    expect(() => parseLoopDefinition(value)).toThrow(rule);
  });
});
