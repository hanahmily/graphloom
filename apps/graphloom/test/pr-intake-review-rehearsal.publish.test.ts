// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

// The pr-intake-review rehearsal's clean intake review, through Publish to the run's end (full tier; test/tiers.ts).

import { describe, expect, it } from "vitest";
import { loadRunState } from "@graphloom/controller";
import { rehearseStopAt } from "../src/rehearsal.js";
import { commandIds, GO, SUITE, useRehearsal } from "./pr-intake-review-rehearsal.js";

const rehearsal = useRehearsal();

describe.skipIf(GO === undefined)(SUITE, () => {
  it("a clean intake review is a post like any: the rehearsal never grants it, so Publish stops posting not enabled before any GitHub write", async () => {
    const env = await rehearsal.ready();
    const stopped = await rehearseStopAt(env.taskPath, "publish", { scenario: "design-clean", offline: true, commands: "stub" });
    expect(stopped).toMatchObject({ stoppedAt: "Publish", status: "stopped", stopReason: "posting not enabled" });
    expect(stopped.blocker).toContain("the clean intake review is still to be posted");
    const state = await loadRunState(stopped.stateDir);
    expect([...new Set(state.receipts.filter((r) => r.valid).map((r) => r.stageId))].sort()).toEqual(["answers", "fetch", "report"]);
    const ids = await commandIds(stopped.stateDir);
    expect(ids.filter((id) => id.startsWith("sandbox-") || id.startsWith("cover-"))).toEqual([]);
    expect(rehearsal.github().requests).toEqual([]);
  }, 180_000);

  it("with stageLabels.transition on, a clean review is stopped before its stage label too: no GitHub write, the labels are left alone", async () => {
    const env = await rehearsal.ready({ stageLabels: { transition: true } });
    const stopped = await rehearseStopAt(env.taskPath, "publish", { scenario: "design-clean", offline: true, commands: "stub" });
    expect(stopped).toMatchObject({ stoppedAt: "Publish", status: "stopped", stopReason: "posting not enabled" });
        expect(rehearsal.github().requests).toEqual([]);
  }, 180_000);

  it("a second review after the author's reply asks the open question alone, has the reply judged, and reaches the same stop", async () => {
    const env = await rehearsal.ready();
    const stopped = await rehearseStopAt(env.taskPath, "publish", { scenario: "re-review-after-reply", offline: true, commands: "stub" });
    expect(stopped).toMatchObject({ stoppedAt: "Publish", status: "stopped", stopReason: "posting not enabled" });
    expect(stopped.blocker).toContain("the clean intake review is still to be posted");
    const state = await loadRunState(stopped.stateDir);
    expect([...new Set(state.receipts.filter((r) => r.valid).map((r) => r.stageId))].sort()).toEqual(["answers", "fetch", "report"]);
    expect(state.evidence.flatMap((e) => (e.payload as { codingAgent?: unknown }).codingAgent !== undefined ? [e.resultSchema] : [])).toEqual(["answers-v1", "reply-judgment-v1"]);
  }, 180_000);
});
