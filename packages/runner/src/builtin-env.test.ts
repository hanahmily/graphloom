// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { afterEach, describe, expect, it, vi } from "vitest";

const seen: Array<Record<string, string | undefined>> = [];
vi.mock("./registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./registry.js")>()),
  createChildExecutorRunner: (options: { env: Record<string, string | undefined>; fallback: unknown }) => {
    seen.push(options.env);
    return options.fallback;
  },
}));

const { createBuiltinExecutorRunner } = await import("./builtin.js");
const { createScriptedRunner } = await import("./scripted.js");

afterEach(() => {
  seen.length = 0;
  delete process.env.GL_TEST_PUSH_TOKEN;
  delete process.env.GL_TEST_READ_TOKEN;
});

describe("an unrestricted package's environment", () => {
  it("inherits the runner's environment without the variables its binding lists in withoutEnv", () => {
    process.env.GL_TEST_PUSH_TOKEN = "push-secret";
    process.env.GL_TEST_READ_TOKEN = "read-secret";
    const manifest = { name: "@graphloom/executor-x", entryModule: "/unused/executors.js", executorIds: ["graphloom.x/run"], isolation: "unrestricted" as const };
    createBuiltinExecutorRunner({
      packages: [
        { manifest, allowUnrestricted: true, withoutEnv: ["GL_TEST_PUSH_TOKEN"] },
        { manifest: { ...manifest, name: "@graphloom/executor-y", executorIds: ["graphloom.y/run"] }, allowUnrestricted: true, withoutEnv: ["GL_TEST_READ_TOKEN"] },
      ],
      fallback: createScriptedRunner({ jobs: [] }),
    });
    // Built last to first.
    const [y, x] = seen;
    expect(x!.GL_TEST_PUSH_TOKEN).toBeUndefined();
    expect(x!.GL_TEST_READ_TOKEN).toBe("read-secret");
    expect(y!.GL_TEST_READ_TOKEN).toBeUndefined();
    expect(y!.GL_TEST_PUSH_TOKEN).toBe("push-secret");
  });
});
