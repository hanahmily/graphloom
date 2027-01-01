// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/** Model and effort per role (docs/design-issue-fix-graph.md, "Model and effort per role"). */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createGraph, parseProfile } from "../src/index.js";
import type { FixRole } from "../src/profile.js";
import { roleInput } from "../src/roles.js";

const SHIPPED = JSON.parse(readFileSync(new URL("../profiles/banyandb.json", import.meta.url), "utf8")) as { harnesses: object; review: Record<string, unknown> };
const { arbiter: _arbiter, ...review } = SHIPPED.review;
const parse = (harnesses: object, arbiter?: object) => parseProfile({ ...SHIPPED, harnesses, review: { ...review, ...(arbiter !== undefined ? { arbiter } : {}) } });
const inputs = (p: ReturnType<typeof parseProfile>) => Object.fromEntries((["implementer", "reviewer", "verifier", "arbiter"] as FixRole[]).map((r) => [r, roleInput(p, r, "a")]));

describe("model and effort per role", () => {
  it("passes each role's model and effort in its jobs' harnessOptions", () => {
    const p = parse({
      implementer: { harness: "claude-code", model: "claude-sonnet-5-6", effort: "high" },
      verifier: { harness: "claude-code", model: "claude-sonnet-5-6", effort: "medium" },
      reviewer: { harness: "codex", model: "gpt-6.3-astra", effort: "medium" },
      arbiter: { harness: "codex", model: "gpt-6.3-astra", effort: "medium" },
    });
    expect(inputs(p)).toEqual({
      implementer: { assignment: "a", harness: "claude-code", harnessOptions: { model: "claude-sonnet-5-6", effort: "high" } },
      verifier: { assignment: "a", harness: "claude-code", harnessOptions: { model: "claude-sonnet-5-6", effort: "medium" } },
      reviewer: { assignment: "a", harness: "codex", harnessOptions: { model: "gpt-6.3-astra", effort: "medium" } },
      arbiter: { assignment: "a", harness: "codex", harnessOptions: { model: "gpt-6.3-astra", effort: "medium" } },
    });
    // What the graph says about its harnesses does not depend on the settings; the supervisor's preference is its own.
    const plain = createGraph().describe({ ...SHIPPED, harnesses: { implementer: "claude-code", reviewer: "codex", verifier: "claude-code", arbiter: "codex" } });
    const set = createGraph().describe({ ...SHIPPED, harnesses: { implementer: { harness: "claude-code", model: "m", effort: "high" }, reviewer: { harness: "codex" }, verifier: "claude-code", arbiter: "codex" } });
    expect(set.agentRoles).toEqual(plain.agentRoles);
    expect(set.supervisor).toEqual(plain.supervisor);
  });

  it("sends what it sent before for harness names alone, an arbiter on Pi included", () => {
    expect(inputs(parse({ implementer: "pi", reviewer: "codex", verifier: "claude-code" }))).toEqual({
      implementer: { assignment: "a", harness: "pi" },
      reviewer: { assignment: "a", harness: "codex" },
      verifier: { assignment: "a", harness: "claude-code" },
      arbiter: { assignment: "a", harness: "codex", harnessOptions: { model: "gpt-6-astra", effort: "high" } },
    });
    expect(roleInput(parse({ arbiter: "pi" }, { model: "m", effort: "anything" }), "arbiter", "a")).toEqual({ assignment: "a", harness: "pi", harnessOptions: { model: "m", effort: "anything" } });
  });

  it("leaves out a setting the profile leaves out, and names Pi's model as Pi takes it", () => {
    const p = parse({ implementer: { harness: "pi", model: "some-model" }, reviewer: { harness: "codex", effort: "minimal" }, verifier: { harness: "claude-code" } });
    expect(roleInput(p, "implementer", "a")).toEqual({ assignment: "a", harness: "pi", harnessOptions: { modelId: "some-model" } });
    expect(roleInput(p, "reviewer", "a")).toEqual({ assignment: "a", harness: "codex", harnessOptions: { effort: "minimal" } });
    expect(roleInput(p, "verifier", "a")).toEqual({ assignment: "a", harness: "claude-code" });
  });

  it("takes harnesses.arbiter over review.arbiter field by field, and the default only on Codex", () => {
    const given = { model: "gpt-x", effort: "xhigh" };
    expect(parse({ arbiter: { harness: "codex", effort: "medium" } }, given).arbiter).toEqual({ model: "gpt-x", effort: "medium" });
    expect(parse({ arbiter: { harness: "codex", model: "gpt-6.3-astra" } }, given).arbiter).toEqual({ model: "gpt-6.3-astra", effort: "xhigh" });
    expect(parse({ arbiter: { harness: "codex" } }, given).arbiter).toEqual(given);
    expect(parse({ arbiter: { harness: "codex", effort: "medium" } }).arbiter).toEqual({ model: "gpt-6-astra", effort: "medium" });
    expect(parse({ arbiter: { harness: "claude-code", effort: "max" } }).arbiter).toEqual({ effort: "max" });
    expect(() => parse({ arbiter: { harness: "codex" } }, { model: "m", effort: "max" })).toThrow(/review.arbiter.effort must be one of minimal, low, medium, high, xhigh for codex/);
  });

  it("checks each harness's options, and keeps the verifier off the reviewer's harness", () => {
    expect(() => parse({ implementer: { harness: "claude-code", effort: "minimal" } })).toThrow(/harnesses.implementer.effort must be one of low, medium, high, xhigh, max for claude-code/);
    expect(() => parse({ reviewer: { harness: "codex", effort: "max" } })).toThrow(/harnesses.reviewer.effort must be one of minimal, low, medium, high, xhigh for codex/);
    expect(() => parse({ implementer: { harness: "pi", effort: "high" } })).toThrow(/harnesses.implementer.effort is not supported: pi takes no effort/);
    expect(() => parse({ implementer: { harness: "gemini" } })).toThrow(/harnesses.implementer.harness must be one of claude-code, codex, pi/);
    expect(() => parse({ implementer: { model: "m" } })).toThrow(/harnesses.implementer.harness must be one of/);
    expect(() => parse({ implementer: { harness: "pi", model: " " } })).toThrow(/harnesses.implementer.model must be a model name/);
    expect(() => parse({ implementer: { harness: "pi", modelId: "m" } })).toThrow(/harnesses.implementer.modelId is not a role setting/);
    // Two models of one harness are not independent.
    expect(() => parse({ reviewer: { harness: "codex", model: "a" }, verifier: { harness: "codex", model: "b" } })).toThrow(/harnesses.verifier must differ from harnesses.reviewer/);
  });
});
