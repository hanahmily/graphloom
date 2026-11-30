// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

// Imports ../dist/cli-runner.js like cli-runner.test.ts: run `npm run build` first, or this tests stale code.
import { describe, expect, it, vi } from "vitest";

const calls: Array<{ exposeHostSockets?: readonly string[]; packages: Array<{ manifest: { name: string } }> }> = [];
vi.mock("@graphloom/runner", async (original) => {
  const real = await original<typeof import("@graphloom/runner")>();
  return {
    ...real,
    createBuiltinExecutorRunner: (options: (typeof calls)[number] & Parameters<typeof real.createBuiltinExecutorRunner>[0]) => {
      calls.push(options);
      return real.createBuiltinExecutorRunner(options);
    },
  };
});

const { createCliRunner } = await import("../dist/cli-runner.js");
const { parseRunnerConfig } = await import("../src/runner-config.js");

describe("host sockets reach every runner the CLI builds", () => {
  const base = { harness: "claude-code", harnesses: ["claude-code", "codex"], allowUnrestricted: true };

  it("passes confinement.exposeHostSockets to the agent runners and the command and GitHub runners alike", () => {
    calls.length = 0;
    createCliRunner(parseRunnerConfig({ ...base, confinement: { exposeHostSockets: ["docker", "bus"] } }), {});
    const names = calls.flatMap((c) => c.packages.map((p) => p.manifest.name));
    expect(names.length).toBeGreaterThan(2);
    // Two agent runners (one per enabled harness) and the command runner.
    expect(calls.length).toBeGreaterThanOrEqual(3);
    for (const call of calls) expect(call.exposeHostSockets).toEqual(["docker", "bus"]);
  });

  it("passes nothing when the config exposes nothing", () => {
    calls.length = 0;
    createCliRunner(parseRunnerConfig(base), {});
    expect(calls.length).toBeGreaterThanOrEqual(3);
    for (const call of calls) expect(call.exposeHostSockets).toBeUndefined();
  });
});
