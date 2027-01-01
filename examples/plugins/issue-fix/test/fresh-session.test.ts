// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import type { AgentSessionView } from "@graphloom/sdk";
import {
  DEFAULT_FRESH_SESSION,
  createGraph,
  freshSessionPolicy,
  handoffLines,
  implementerChain,
  implementerSessionChoice,
  parseProfile,
  shippedProfile,
  type Handoff,
} from "../src/index.js";
import { contextPart, type RunContext } from "../src/run-context.js";
import { fitParts } from "../src/fit-assignment.js";
import { ASSIGNMENT_BUDGET_CHARS } from "../src/kit/fit.js";

const BANYANDB = shippedProfile("banyandb") as Record<string, unknown>;
const policyOf = (implementer: unknown) => freshSessionPolicy(parseProfile({ ...BANYANDB, implementer }));

const T0 = Date.parse("2026-12-20T00:00:00.000Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();

/** An implementer session; `minutes` its turn's wall time (from `start`), or no recorded start when undefined. */
function session(op: string, over: Partial<AgentSessionView> & { start?: number; minutes?: number } = {}): AgentSessionView {
  const { start = 0, minutes, ...rest } = over;
  return {
    operationId: op,
    stageId: "fix",
    attempt: 1,
    generation: 1,
    dispatchKey: "implementer",
    executorId: "graphloom.coding-agent/run",
    status: "ok",
    ...(minutes !== undefined ? { startedAt: at(start), settledAt: at(start + minutes) } : { settledAt: at(start) }),
    ...rest,
  };
}

/** A chain of `n` sessions, each continuing the one before, `minutes` each. */
function chain(n: number, minutes?: number, from = 1): AgentSessionView[] {
  return Array.from({ length: n }, (_, i) =>
    session(`op-${from + i}`, { start: i * 100, ...(minutes !== undefined ? { minutes } : {}), ...(i > 0 ? { continuedFrom: `op-${from + i - 1}` } : {}) }),
  );
}

const view = (agentSessions: AgentSessionView[], generation = 1) => ({ agentSessions, generation });

describe("the fresh-session policy in the profile (implementer.freshSession)", () => {
  it("is on by default, at two hours of agent time or six continuations", () => {
    expect(DEFAULT_FRESH_SESSION).toEqual({ afterMinutes: 120, afterContinuations: 6 });
    expect(freshSessionPolicy(parseProfile(BANYANDB))).toEqual({ policy: DEFAULT_FRESH_SESSION });
    expect(policyOf({})).toEqual({ policy: DEFAULT_FRESH_SESSION });
    expect(policyOf({ freshSession: true })).toEqual({ policy: DEFAULT_FRESH_SESSION });
  });

  it("takes false to turn it off, and either bound on its own (the other keeps its default)", () => {
    expect(policyOf({ freshSession: false })).toEqual({ policy: false });
    expect(policyOf({ freshSession: { afterMinutes: 90 } })).toEqual({ policy: { afterMinutes: 90, afterContinuations: 6 } });
    expect(policyOf({ freshSession: { afterContinuations: 3 } })).toEqual({ policy: { afterMinutes: 120, afterContinuations: 3 } });
  });

  it("names the first problem, and describe refuses a profile that has one", () => {
    expect(policyOf("yes")).toEqual({ problem: expect.stringContaining("implementer must be an object") });
    expect(policyOf({ fresh: true })).toEqual({ problem: "implementer.fresh is not an implementer setting; the only one is freshSession" });
    expect(policyOf({ freshSession: 3 })).toEqual({ problem: expect.stringContaining("implementer.freshSession must be true, false or an object") });
    expect(policyOf({ freshSession: { afterHours: 2 } })).toEqual({ problem: "implementer.freshSession.afterHours is not a bound; they are afterMinutes and afterContinuations" });
    expect(policyOf({ freshSession: { afterMinutes: 0 } })).toEqual({ problem: "implementer.freshSession.afterMinutes must be a whole number from 1 to 1440" });
    expect(policyOf({ freshSession: { afterContinuations: 1.5 } })).toEqual({ problem: "implementer.freshSession.afterContinuations must be a whole number from 1 to 64" });
    expect(() => createGraph().describe({ ...BANYANDB, implementer: { freshSession: { afterMinutes: -1 } } })).toThrow("implementer.freshSession.afterMinutes must be a whole number from 1 to 1440");
    expect(createGraph().describe({ ...BANYANDB, implementer: { freshSession: false } }).stages.map((st) => st.id)).toContain("fix");
  });
});

describe("the implementer's continued chain", () => {
  it("follows the newest implementer session back through what it continued, summing the turns' recorded wall time", () => {
    const sessions = [...chain(3, 30), session("op-r", { dispatchKey: "verify:graphloom.coding-agent/run", stageId: "review", minutes: 500 })];
    const c = implementerChain(view(sessions))!;
    expect(c.head.operationId).toBe("op-3");
    expect(c.sessions.map((s) => s.operationId)).toEqual(["op-1", "op-2", "op-3"]);
    expect(c).toMatchObject({ continuations: 2, agentMs: 90 * 60_000, untimed: 0 });
  });

  it("counts a turn without a recorded start (an older controller) as a continuation, never as time", () => {
    const c = implementerChain(view([...chain(2), session("op-3", { start: 300, minutes: 20, continuedFrom: "op-2" })]))!;
    expect(c).toMatchObject({ continuations: 2, agentMs: 20 * 60_000, untimed: 2 });
  });

  it("starts over at a fresh session: only what continued it counts", () => {
    const sessions = [...chain(7, 30), ...chain(2, 30, 20)];
    const c = implementerChain(view(sessions))!;
    expect(c.sessions.map((s) => s.operationId)).toEqual(["op-20", "op-21"]);
    expect(c.continuations).toBe(1);
  });
});

describe("continuing or starting fresh", () => {
  const policy = DEFAULT_FRESH_SESSION;

  it("has nothing to continue before the first session", () => {
    expect(implementerSessionChoice(view([]), policy)).toEqual({});
  });

  it("continues below both bounds: a short run never starts fresh", () => {
    // A plan, an implement pass and four corrections, 15 minutes each: 90 minutes over five continuations.
    expect(implementerSessionChoice(view(chain(6, 15)), policy)).toEqual({ continueFrom: "op-6" });
  });

  it("starts fresh at the time bound, saying what the chain ran", () => {
    const choice = implementerSessionChoice(view(chain(3, 45)), policy);
    expect(choice.continueFrom).toBeUndefined();
    expect(choice.fresh!.why).toBe("the continued session ran 135 min over 2 continuation(s); bounds: 120 min or 6 continuations");
    expect(choice.fresh!.chain.head.operationId).toBe("op-3");
    // Exactly at the bound counts.
    expect(implementerSessionChoice(view(chain(2, 60)), policy).fresh).toBeDefined();
    expect(implementerSessionChoice(view(chain(2, 59)), policy)).toEqual({ continueFrom: "op-2" });
  });

  it("starts fresh at the continuation bound, with or without recorded times", () => {
    expect(implementerSessionChoice(view(chain(6, 1)), policy)).toEqual({ continueFrom: "op-6" });
    expect(implementerSessionChoice(view(chain(7, 1)), policy).fresh!.why).toBe("the continued session ran 7 min over 6 continuation(s); bounds: 120 min or 6 continuations");
    expect(implementerSessionChoice(view(chain(7)), policy).fresh!.why).toBe("the continued session ran over 6 continuation(s) (its agent time is not recorded); bounds: 120 min or 6 continuations");
  });

  it("says which turns its time covers when only some have a recorded start", () => {
    const sessions = [...chain(6), session("op-7", { start: 700, minutes: 30, continuedFrom: "op-6" })];
    expect(implementerSessionChoice(view(sessions), policy).fresh!.why).toBe(
      "the continued session ran 30 min of agent time in the 1 of its 7 turns whose start is recorded over 6 continuation(s); bounds: 120 min or 6 continuations",
    );
  });

  it("never starts fresh when the profile turns it off", () => {
    expect(implementerSessionChoice(view(chain(30, 60)), false)).toEqual({ continueFrom: "op-30" });
  });

  it("judges a timed-out last turn like any other: below the bounds the run keeps it, past them it starts fresh", () => {
    const timedOut = (n: number, minutes: number) => chain(n, minutes).map((s, i) => (i === n - 1 ? { ...s, status: "failed" as const } : s));
    expect(implementerSessionChoice(view(timedOut(2, 20)), policy)).toEqual({ continueFrom: "op-2" });
    expect(implementerSessionChoice(view(timedOut(2, 70)), policy).fresh).toBeDefined();
  });

  it("does not continue a session a later generation recorded, across a resume onto an earlier one's view", () => {
    // The view of generation 1 does not see generation 2's sessions: it continues its own chain's head.
    const sessions = [...chain(2, 10), session("op-3", { generation: 2, start: 300, minutes: 10, continuedFrom: "op-2" })];
    expect(implementerSessionChoice(view(sessions, 1), policy)).toEqual({ continueFrom: "op-2" });
    expect(implementerSessionChoice(view(sessions, 2), policy)).toEqual({ continueFrom: "op-3" });
  });
});

describe("the hand-off of a fresh session", () => {
  const handoff = (over: Partial<Handoff> = {}): Handoff => ({
    why: "the continued session ran 134 min over 7 continuation(s); bounds: 120 min or 6 continuations",
    base: "0123456789abcdef0123",
    changed: ["pkg/timestamp/scheduler.go", "pkg/timestamp/scheduler_test.go"],
    changedCurrent: true,
    previous: "(implement pass, status ready) Warn at the timeout while the action is still running.",
    pinned: ["I2's regression test `TestNegative` in `pkg/timestamp/negative_test.go`"],
    issuesFile: true,
    issues: ["I3 [reopened] pkg/timestamp/scheduler.go:90 (P1): Close waits forever"],
    ...over,
  });

  it("says why, and hands over the change, the last report, the pinned tests and the open issues", () => {
    const text = handoffLines(handoff()).join("\n");
    expect(text).toContain("You start a fresh session: GraphLoom ended the implementer's session (the continued session ran 134 min over 7 continuation(s)");
    expect(text).toContain("on top of the base commit 0123456789ab. It changes these files:\n  - pkg/timestamp/scheduler.go\n  - pkg/timestamp/scheduler_test.go");
    expect(text).toContain("Run `git status --short` and `git diff HEAD` first");
    expect(text).toContain("- Your predecessor's last report (its own words, unverified): (implement pass, status ready) Warn at the timeout while the action is still running.");
    expect(text).toContain("keep each file as it is");
    expect(text).toContain("  - I2's regression test `TestNegative` in `pkg/timestamp/negative_test.go`");
    expect(text).toContain("- The run's review issues are in .graphloom/issues.json, each with its history; still open:\n  - I3 [reopened]");
    expect(text).toContain("they bind you as they bound your predecessor");
    expect(text).not.toContain("ended without a result");
  });

  it("tells a read-only session to read the diff or the files, never to run Git", () => {
    for (const diff of [undefined, ".graphloom/review/change-1.diff"]) {
      const text = handoffLines(handoff({ readOnly: true, ...(diff !== undefined ? { diff } : {}) })).join("\n");
      expect(text).toContain(diff !== undefined ? `Read ${diff}, its diff, first` : "Read these files first");
      expect(text).not.toContain("`git ");
    }
  });

  it("says when the predecessor's last turn ended without a result, and when the listed files are an earlier candidate's", () => {
    const text = handoffLines(handoff({ ended: "agent job timed out after 3600000 ms", changedCurrent: false })).join("\n");
    expect(text).toContain("- Its last turn ended without a result (agent job timed out after 3600000 ms): its unfinished edits, if any, are in the worktree; check what is done before you go on.");
    expect(text).toContain("At its last check it changed these files (the worktree may hold later edits):");
  });

  it("says so when no check listed the change yet", () => {
    expect(handoffLines(handoff({ changed: [] })).join("\n")).toContain("No check has listed its files yet.");
  });

  it("fits the assignment's budget: a long issue and request become files of their own and long lists are cut with a note", () => {
    const long = handoff({ changed: Array.from({ length: 4_000 }, (_, i) => `pkg/generated/file_${i}.go`) });
    const governing: RunContext = {
      snapshot: `# apache/skywalking#14111\n\n${"The scheduler must warn and keep waiting. ".repeat(2_500)}`,
      request: `Fix apache/skywalking#14111.\n\nDecisions:\n${"- a decision the planner was given\n".repeat(300)}`.trim(),
    };
    const build = (parts: { governing?: string[]; handoff?: string[]; files: string[]; feedback: string[] }) => [...(parts.handoff ?? []), ...(parts.governing ?? []), ...parts.files, ...parts.feedback].join("\n");
    const fitted = fitParts({ feedback: [{ text: "lint exited 2" }], handoff: long, governing }, build);
    expect(fitted.text.length).toBeLessThanOrEqual(ASSIGNMENT_BUDGET_CHARS);
    for (const [stem, text] of [["issue-snapshot-", governing.snapshot], ["operator-request-", governing.request]] as const) {
      const file = fitted.spills.find((s) => s.name.startsWith(stem))!;
      expect(file.text).toBe(`${text}\n`);
      expect(fitted.text).toContain(`It is the file .graphloom/review/${file.name}`);
    }
    expect(fitted.text).toMatch(/… and \d+ more; `git status --short` lists every one/);
    // Parts that fit are inlined whole.
    const small = fitParts({ feedback: [], handoff: handoff(), governing: { snapshot: "the issue" } }, build);
    expect(small).toEqual({ text: [...handoffLines(handoff()), ...contextPart({ snapshot: "the issue" }).lines].join("\n"), spills: [] });
  });
});
