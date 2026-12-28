// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { keepStartingPrivateState } from "./private-state.js";
import type { GraphDecision } from "./types.js";

const write: GraphDecision = {
  action: { type: "stop", stop: { reason: "x", blocker: "y", retryable: false } },
  reason: "prepare the job's files",
  privateState: JSON.stringify({ corrections: 2 }),
};

describe("keepStartingPrivateState", () => {
  it("replaces the state a preparatory decision set with the one the call started with", () => {
    const kept = keepStartingPrivateState({ privateState: JSON.stringify({ corrections: 1 }) }, write);
    expect(kept.privateState).toBe(JSON.stringify({ corrections: 1 }));
    expect(kept.action).toBe(write.action);
    expect(kept.reason).toBe(write.reason);
  });

  it("leaves no state when the run held none, so the controller records no change", () => {
    const kept = keepStartingPrivateState({}, write);
    expect(kept).not.toHaveProperty("privateState");
  });

  it("does not change its input", () => {
    keepStartingPrivateState({}, write);
    expect(write.privateState).toBe(JSON.stringify({ corrections: 2 }));
  });
});
