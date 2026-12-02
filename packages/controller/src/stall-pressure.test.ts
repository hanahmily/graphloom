// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { SupervisorProviderError } from "@graphloom/supervisor";
import { decideFailureStop } from "./loop.js";
import { classifyStop } from "./stop-class.js";

const stall = new SupervisorProviderError({ failureClass: "timeout", message: "Claude Code stalled: no model output within 120s" });
const pressured = { cgroup: "/sys/fs/cgroup/hub/l-x", current: 3_930_000_000, high: 2_500_000_000, highEvents: 812, fullAvg60: 94.25, underPressure: true };

describe("a supervisor stall under memory pressure", () => {
  it("is recorded as the host's stall, with the cgroup's figures, not as a provider timeout", () => {
    const stop = decideFailureStop(stall, pressured);
    expect(stop.stopReason).toBe("supervisor stalled under memory pressure: Claude Code stalled: no model output within 120s");
    expect(stop.blocker).toMatch(/launch memory 3748 MiB, memory\.high 2384 MiB, memory\.events high 812, memory pressure full avg60 94\.25%/);
    expect(stop.blocker).toMatch(/the provider was not shown to fail/);
    expect(classifyStop({ status: "stopped", stopReason: stop.stopReason })).toMatchObject({ retryable: true, kind: "memory pressure" });
  });

  it("stays a provider timeout when the launch was not under pressure, or nothing could be read", () => {
    for (const pressure of [undefined, { ...pressured, current: 1_000_000_000, fullAvg60: 0, underPressure: false }]) {
      expect(decideFailureStop(stall, pressure).stopReason).toBe("supervisor provider timeout: Claude Code stalled: no model output within 120s");
    }
  });
});
