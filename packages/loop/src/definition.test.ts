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
  it("reads limits.maxLivePerGroup as a positive integer, absent by default, and refuses anything else", () => {
    expect(parseLoopDefinition(good).limits.maxLivePerGroup).toBeUndefined();
    expect(parseLoopDefinition({ ...good, limits: { ...good.limits, maxLivePerGroup: 1 } }).limits.maxLivePerGroup).toBe(1);
    for (const bad of [0, -1, 1.5, "1"]) expect(() => parseLoopDefinition({ ...good, limits: { ...good.limits, maxLivePerGroup: bad } })).toThrow(/maxLivePerGroup must be a positive integer/);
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
  it("keeps a task's toolchains as the name to version map a task file's block parses to", () => {
    const d = parseLoopDefinition({ ...good, task: { request: "x", toolchains: { go: "1.27.4", node: "24.22.3" } } });
    expect(d.task!.toolchains).toEqual({ go: "1.27.4", node: "24.22.3" });
    expect(parseLoopDefinition({ ...good, task: { request: "x", toolchains: { java: "25.0.4" } } }).task!.toolchains).toEqual({ java: "25.0.4" });
    expect(parseLoopDefinition({ ...good, task: { request: "x" } }).task!.toolchains).toBeUndefined();
    // Or the repository file that names the version, read at each run's base: stable across the repository's bumps.
    expect(parseLoopDefinition({ ...good, task: { request: "x", toolchains: { go: "from:go.mod", node: "from:web/.nvmrc" } } }).task!.toolchains).toEqual({ go: "from:go.mod", node: "from:web/.nvmrc" });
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
    ["task toolchains not an object", { ...good, task: { request: "x", toolchains: "go 1.27.4" } }, /task.toolchains must be an object/],
    ["task toolchains an array", { ...good, task: { request: "x", toolchains: ["go"] } }, /task.toolchains must be an object/],
    ["task toolchains null", { ...good, task: { request: "x", toolchains: null } }, /task.toolchains must be an object/],
    ["task toolchains empty", { ...good, task: { request: "x", toolchains: {} } }, /names none/],
    ["task toolchains too many", { ...good, task: { request: "x", toolchains: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`t${i}`, "1"])) } }, /more than 8/],
    ["task toolchain name upper case", { ...good, task: { request: "x", toolchains: { Go: "1.27.4" } } }, /"Go" is not a toolchain name/],
    ["task toolchain name a path", { ...good, task: { request: "x", toolchains: { "../go": "1.27.4" } } }, /not a toolchain name/],
    ["task toolchain name __proto__", { ...good, task: JSON.parse('{"request":"x","toolchains":{"__proto__":"1"}}') }, /not a toolchain name/],
    ["task toolchain version a number", { ...good, task: { request: "x", toolchains: { go: 1.27 } } }, /task.toolchains.go must be a string/],
    ["task toolchain version null", { ...good, task: { request: "x", toolchains: { go: null } } }, /must be a string/],
    ["task toolchain version empty", { ...good, task: { request: "x", toolchains: { go: "" } } }, /not an exact version/],
    ["task toolchain version a range", { ...good, task: { request: "x", toolchains: { go: ">=1.27" } } }, /not an exact version.*no range, no path/],
    ["task toolchain version a caret range", { ...good, task: { request: "x", toolchains: { node: "^24" } } }, /not an exact version/],
    ["task toolchain from a path leaving the repository", { ...good, task: { request: "x", toolchains: { go: "from:../go.mod" } } }, /nor "from:<file>"/],
    ["task toolchain from an absolute path", { ...good, task: { request: "x", toolchains: { go: "from:/go.mod" } } }, /nor "from:<file>"/],
    ["task toolchain from nothing", { ...good, task: { request: "x", toolchains: { go: "from:" } } }, /nor "from:<file>"/],
    ["task toolchain version a path", { ...good, task: { request: "x", toolchains: { go: "/opt/go1.27.4" } } }, /not an exact version/],
    ["task toolchain version with a newline", { ...good, task: { request: "x", toolchains: { go: "1.27.4\nrequest: y" } } }, /not an exact version/],
    ["task toolchain version too long", { ...good, task: { request: "x", toolchains: { go: "1".repeat(65) } } }, /not an exact version/],
  ];
  it.each(refusals)("refuses %s", (_n, value, rule) => {
    expect(() => parseLoopDefinition(value)).toThrow(LoopDefinitionError);
    expect(() => parseLoopDefinition(value)).toThrow(rule);
  });

  describe("limits.maxStartsPerDay", () => {
    const limits = (extra: Record<string, unknown>) => ({ ...good, limits: { maxStartsPerTick: 1, maxLiveRuns: 1, ...extra } });
    it("is optional: absent means no daily cap, and a declared count is kept", () => {
      expect(parseLoopDefinition(limits({})).limits).toEqual({ maxStartsPerTick: 1, maxLiveRuns: 1 });
      expect(parseLoopDefinition(limits({ maxStartsPerDay: 4 })).limits.maxStartsPerDay).toBe(4);
    });
    it("refuses what is not a positive count, and maxLiveRuns stays required", () => {
      for (const v of [0, -1, 1.5, "5", null, true]) expect(() => parseLoopDefinition(limits({ maxStartsPerDay: v }))).toThrow(/maxStartsPerDay must be a positive integer/);
      expect(() => parseLoopDefinition({ ...good, limits: { maxStartsPerTick: 1 } })).toThrow(/maxLiveRuns must be a positive integer/);
    });
  });

  describe("hold", () => {
    it('is "loop" (the whole-loop hold) when the file says nothing, and "subject" or "loop" when it does', () => {
      expect(parseLoopDefinition(good).hold).toBeUndefined();
      expect(parseLoopDefinition({ ...good, hold: "subject" }).hold).toBe("subject");
      expect(parseLoopDefinition({ ...good, hold: "loop" }).hold).toBe("loop");
    });
    it("refuses anything else", () => {
      for (const hold of ["both", "", 1, true]) expect(() => parseLoopDefinition({ ...good, hold })).toThrow(/hold must be "loop"/);
    });
  });

  describe("retick", () => {
    it("keeps the outcome labels, `after` defaulting to 1m", () => {
      expect(parseLoopDefinition({ ...good, retick: { on: ["merged", "merged", "pushed"] } }).retick).toEqual({ on: ["merged", "pushed"], after: "1m", afterMs: 60_000 });
      expect(parseLoopDefinition({ ...good, retick: { on: ["merged"], after: "5m" } }).retick).toMatchObject({ after: "5m", afterMs: 300_000 });
      expect(parseLoopDefinition(good).retick).toBeUndefined();
    });
    it.each([
      [{}, /retick.on must list 1 to 8/],
      [{ on: [] }, /retick.on must list 1 to 8/],
      [{ on: ["a", "b", "c", "d", "e", "f", "g", "h", "i"] }, /retick.on must list 1 to 8/],
      [{ on: ["no spaces"] }, /each outcome label/],
      [{ on: [3] }, /each outcome label/],
      [{ on: ["merged"], after: "30s" }, /at least 1m/],
      [{ on: ["merged"], after: "1d" }, /at most the loop's interval/],
      [{ on: ["merged"], after: "soon" }, /retick.after must be/],
      [{ on: ["merged"], then: 1 }, /unknown retick property/],
    ])("refuses %j", (retick, message) => {
      expect(() => parseLoopDefinition({ ...good, retick })).toThrow(message);
    });
    it("refuses a non-object", () => {
      expect(() => parseLoopDefinition({ ...good, retick: "merged" })).toThrow(/retick must be an object/);
    });
  });
});
