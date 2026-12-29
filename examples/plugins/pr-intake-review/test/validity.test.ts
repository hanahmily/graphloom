// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { EvidenceRecord } from "@graphloom/sdk";
import { describe, expect, it } from "vitest";
import { parseNecessity } from "../src/answers.js";
import { defaultNecessity } from "../src/rehearsal-qa.js";
import { findingDetail, supportedFindings } from "../src/necessity.js";
import { parseStageLabels, TRANSITION_STAGE_LABEL } from "../src/kit/stagelabels.js";
import { CLOSE_PULL, CLOSING_NOT_ENABLED, INVALID_CLOSED_OUTCOME, VALIDITY_APPROVAL, VALIDITY_STOP_REASON } from "../src/validity.js";
import { validatorById } from "../src/validators.js";
import { BANYANDB, candidateEvidence, qaOf, SHIPPED, simulate, type Simulation } from "./support.js";

const CONFIG = { ...BANYANDB, stageLabels: { transition: true } };
const end = (scenarioName: string, over: Parameters<typeof simulate>[0] = {}): Simulation => simulate({ scenarioName, maxSteps: 900, through: "end", config: CONFIG, ...over });
const stopOf = (s: Simulation) => (s.final.action.type === "stop" ? s.final.action.stop : undefined);
const GRANTED = [TRANSITION_STAGE_LABEL, CLOSE_PULL].map((e) => ({ id: e.id, version: "1", effectGranted: true }));
const NO_CLOSE = GRANTED.map((e) => (e.id === CLOSE_PULL.id ? { ...e, effectGranted: false } : e));

const answer = (inputs: Record<string, string>, decision: "approve" | "decline" = "approve"): EvidenceRecord => ({
  ref: "op1",
  kind: "other",
  payload: { type: "operator-approval", approvalId: VALIDITY_APPROVAL, decision, inputs, operator: "maintainer", at: "t", generation: 1 },
} as unknown as EvidenceRecord);
const VALID = [answer({ verdict: "valid", reason: "the callers do reach it" })];
const INVALID = [answer({ verdict: "invalid", reason: "nobody asked for this strictness" })];
const FINDINGS = ["finding-rare-edge-case", "finding-over-strict-scope"] as const;

describe("a supported finding stops the run for the maintainer (design §5.6.2)", () => {
  for (const name of FINDINGS) {
    it(`${name}: stops on pr-validity before any question or post, naming the resume command`, () => {
      const sim = end(name);
      const stop = stopOf(sim);
      expect(stop?.reason).toBe(VALIDITY_STOP_REASON);
      expect(stop?.needs).toBe("decision");
      expect(stop?.blocker).toContain(`--approve ${VALIDITY_APPROVAL} --input verdict=invalid --input reason=`);
      expect(stop?.blocker).toContain(`--approve ${VALIDITY_APPROVAL} --input verdict=valid`);
      expect(sim.github.creates).toEqual([]);
      expect(sim.github.closes).toEqual([]);
      expect(sim.github.transitions).toEqual([]);
    });

    it(`${name}: valid goes on with the remaining questions and posts as a run without the finding would`, () => {
      const sim = end(name, { seed: VALID, executors: GRANTED });
      expect(sim.github.creates).toHaveLength(1);
      expect(String(sim.github.creates[0]!.body)).not.toContain("Intake review: invalid");
      expect(sim.github.closes).toEqual([]);
      expect(qaOf(sim).questions.length).toBeGreaterThan(1);
    });

    it(`${name}: invalid posts one review with the reason, then closes, then moves gl:invalid`, () => {
      const sim = end(name, { seed: INVALID, executors: GRANTED });
      expect(sim.github.creates).toHaveLength(1);
      const body = String(sim.github.creates[0]!.body);
      expect(body.split("\n")[0]).toBe("Intake review: invalid");
      expect(body).toContain("nobody asked for this strictness");
      expect(sim.github.creates[0]!.comments ?? []).toEqual([]);
      expect(sim.github.closes).toHaveLength(1);
      expect(sim.github.closes[0]).toMatchObject({ owner: "apache", repo: "skywalking-banyandb", number: 7 });
      expect(sim.github.transitions.map((t) => t.to)).toEqual(["gl:invalid"]);
      const order = sim.jobs.map((j) => j.executor?.id ?? "");
      expect(order.indexOf(CLOSE_PULL.id)).toBeGreaterThan(order.indexOf("graphloom.github/create-pull-review"));
      expect(order.indexOf(TRANSITION_STAGE_LABEL.id)).toBeGreaterThan(order.indexOf(CLOSE_PULL.id));
      expect(qaOf(sim).questions.map((q) => q.id)).toEqual(["N1"]);
      expect(stopOf(sim)?.reason).toBe("complete");
      expect(JSON.stringify(stopOf(sim))).toContain(INVALID_CLOSED_OUTCOME);
    });

    it(`${name}: invalid without the close grant posts the review, then stops naming the grant`, () => {
      const sim = end(name, { seed: INVALID, executors: NO_CLOSE });
      expect(sim.github.creates).toHaveLength(1);
      expect(sim.github.closes).toEqual([]);
      const stop = stopOf(sim);
      expect(stop?.reason).toBe(CLOSING_NOT_ENABLED);
      expect(stop?.needs).toBe("authority");
      expect(stop?.blocker).toContain("github.closeTokenEnv");
    });
  }

  it("the Publish validator does not accept an invalid pull request that was never closed (a recovery cannot pass over the close)", () => {
    const digest = (s: Simulation): string => s.evidence.flatMap((e) => (e.candidateDigest !== undefined ? [e.candidateDigest] : [])).at(-1) ?? "d0";
    const check = (s: Simulation) => validatorById("review-published")!.evaluate({ requirementId: "review-published", statement: "", evidence: candidateEvidence(s.evidence, digest(s)), candidateDigest: digest(s), config: CONFIG, history: [] } as never);
    expect(check(end(FINDINGS[0], { seed: INVALID, executors: NO_CLOSE })).status).not.toBe("passed");
    expect(check(end(FINDINGS[0], { seed: INVALID, executors: GRANTED })).status).toBe("passed");
  });

  it("an invalid verdict closes even when the head moved after the review started", () => {
    const sim = end(FINDINGS[0], { seed: INVALID, executors: GRANTED, live: { heads: ["f".repeat(40)] } });
    expect(sim.github.closes).toHaveLength(1);
  });

  it("an already closed pull request is reconciled; a merged one is refused and stops for the operator", () => {
    expect(stopOf(end(FINDINGS[0], { seed: INVALID, executors: GRANTED, close: "reconciled" }))?.reason).toBe("complete");
    const refused = end(FINDINGS[0], { seed: INVALID, executors: GRANTED, close: "refused" });
    expect(stopOf(refused)?.needs).toBe("decision");
    expect(refused.github.transitions).toEqual([]);
  });

  it("a declined or incomplete answer keeps waiting", () => {
    expect(stopOf(end(FINDINGS[0], { seed: [answer({}, "decline")] }))?.reason).toBe(VALIDITY_STOP_REASON);
    expect(stopOf(end(FINDINGS[0], { seed: [answer({ verdict: "invalid", reason: "" })] }))?.reason).toBe(VALIDITY_STOP_REASON);
  });
});

describe("a finding that is not supported, or has no citation, changes nothing", () => {
  for (const name of ["finding-partial", "finding-uncited"]) {
    it(`${name}: no stop, every question asked, one review posted`, () => {
      const sim = end(name, { executors: GRANTED });
      expect(stopOf(sim)?.reason).toBe("complete");
      expect(sim.github.creates).toHaveLength(1);
      expect(sim.github.closes).toEqual([]);
      expect(qaOf(sim).questions.length).toBeGreaterThan(1);
    });
  }

  it("with no answer checker (the shipped profile) a cited finding stops the run, said to be unchecked, with its evidence inline", () => {
    for (const name of [...FINDINGS, "finding-partial"]) {
      const sim = simulate({ scenarioName: name, maxSteps: 900, through: "end", config: SHIPPED });
      const stop = stopOf(sim);
      expect(stop?.reason, name).toBe(VALIDITY_STOP_REASON);
      expect(stop?.needs).toBe("decision");
      expect(stop?.blocker).toContain("no answer checker ran");
      expect(stop?.blocker).toContain("[unchecked (no answer checker ran)]");
      // The trigger condition or design statement and the changed lines, as quotes, so the inbox is enough to judge.
      expect(stop?.blocker).toMatch(/Changed lines:\n\s+`pkg\/schema\/ttl\.go:6` \(head\): "func ParseTTL"/);
      expect(stop?.blocker).toMatch(/(Evidence in the base|Design statement):\n\s+`/);
      expect(sim.github.creates).toEqual([]);
    }
  });

  it("with no answer checker an uncited finding never stops; valid and invalid answers go on as with a checker", () => {
    const sim = simulate({ scenarioName: "finding-uncited", maxSteps: 900, through: "end", config: SHIPPED });
    expect(stopOf(sim)?.reason).not.toBe(VALIDITY_STOP_REASON);
    expect(qaOf(sim).questions.length).toBeGreaterThan(1);
    const invalid = simulate({ scenarioName: FINDINGS[0], maxSteps: 900, through: "end", config: SHIPPED, seed: INVALID, executors: GRANTED });
    expect(invalid.github.closes).toHaveLength(1);
    expect(String(invalid.github.creates[0]!.body)).toContain("unchecked (no answer checker ran)");
    const valid = simulate({ scenarioName: FINDINGS[0], maxSteps: 900, through: "end", config: SHIPPED, seed: VALID, executors: GRANTED });
    expect(valid.github.closes).toEqual([]);
    expect(qaOf(valid).questions.length).toBeGreaterThan(1);
  });

  it("with an answer checker a partial finding still stops nothing", () => {
    expect(stopOf(end("finding-partial"))?.reason).not.toBe(VALIDITY_STOP_REASON);
  });

  it("a run without a finding behaves as before: no approval is asked, no close", () => {
    const sim = end("design-clean", { executors: GRANTED });
    expect(stopOf(sim)?.reason).toBe("complete");
    expect(sim.github.closes).toEqual([]);
  });
});

describe("the necessity result", () => {
  const base = defaultNecessity("A change");
  it("reads a result without findings (necessity-v1 written before this change)", () => {
    const { findings: _f, ...old } = base as unknown as Record<string, unknown>;
    expect("problems" in parseNecessity(old)).toBe(false);
  });

  it("drops a finding with no citation, and says so", () => {
    const read = parseNecessity({ ...base, findings: [{ kind: "rare-edge-case", claim: "c", explanation: "e", evidence: [], changed: [], principle: "" }] });
    if ("problems" in read) throw new Error(read.problems.join("; "));
    expect((read.answers[0] as unknown as { necessity: { findings: unknown[] } }).necessity.findings).toEqual([]);
    expect(supportedFindings({ necessity: { conclusion: "necessary", findings: [] }, check: { verdict: "unchecked" } })).toEqual([]);
    expect([...read.notes.values()].flat().join(" ")).toMatch(/citation|finding/);
  });
});

describe("the stop's inline evidence", () => {
  const cite = (path: string, quote: string) => ({ path, tree: "base" as const, start: 3, end: 4, quote });
  const finding = { kind: "over-strict-scope" as const, claim: "c".repeat(800), explanation: "e".repeat(800), evidence: [], changed: [{ ...cite("a/b.go", "func Changed"), tree: "head" as const }], principle: "P1" };

  it("keeps the citations and the whole prose when the prose is at its limit", () => {
    const text = findingDetail(finding, [{ id: "P1", verdict: "breaks", explanation: "x", citations: [cite("docs/p.md", "one thing per change")] }]);
    expect(text).toContain('`a/b.go:3-4` (head): "func Changed"');
    expect(text).toContain(finding.claim);
    expect(text).toContain(finding.explanation);
    expect(text).not.toContain("…");
  });

  it("shows a broken principle's citations when the finding cites no design statement itself", () => {
    expect(findingDetail(finding, [{ id: "P1", verdict: "breaks", explanation: "x", citations: [cite("docs/p.md", "one thing per change")] }])).toContain('Design principle P1 (broken):\n    `docs/p.md:3-4` (base): "one thing per change"');
  });
});

describe("the profile's stageLabels.invalid", () => {
  it("accepts a gl: label and refuses another", () => {
    expect(parseStageLabels({ transition: true, invalid: "gl:rejected" })).toMatchObject({ invalid: "gl:rejected" });
    expect(parseStageLabels({ transition: true, invalid: "rejected" })).toMatchObject({ problem: expect.stringContaining("stageLabels.invalid") });
  });
});
