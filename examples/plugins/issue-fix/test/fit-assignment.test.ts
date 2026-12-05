// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import type { DecisionRecord } from "../src/decision-record.js";
import { feedbackText, fitParts, fitWhole, type FeedbackItem } from "../src/fit-assignment.js";
import { ASSIGNMENT_BUDGET_CHARS, MAX_ASSIGNMENT_CHARS } from "../src/kit/fit.js";
import { implementInstruction, planRevisionInstruction } from "../src/prompts.js";
import { parseProfile, shippedProfile } from "../src/index.js";

// Synthetic data only: long findings over many rounds, a decision record that grew, rulings and test files.
const profile = parseProfile(shippedProfile("graphloom"));
const prose = (n: number, seed: number | string) => `Item ${seed}: the handler drops the error and the caller retries without a bound. `.repeat(Math.ceil(n / 80)).slice(0, n);

const record = (decisions: number): DecisionRecord => ({
  status: "ready",
  summary: prose(800, "summary"),
  title: "Bound the retries",
  test: { package: "./pkg/retry", name: "TestRetryIsBounded", expectedValueSource: "the issue" },
  productionCaller: "pkg/retry.Do",
  decisions: Array.from({ length: decisions }, (_, i) => ({ point: `Point ${i}`, tier: "implementation", options: [prose(300, i), prose(300, i + 1)], chosen: prose(300, i), basis: prose(600, i) })),
  openQuestions: [],
  acceptance: Array.from({ length: 8 }, (_, i) => ({ id: `A${i + 1}`, text: prose(400, `A${i + 1}`) })),
});

/** Round r's feedback: every finding of rounds 1..r, those of earlier rounds marked fixed and awaiting the reviewer. */
function rounds(r: number, perRound: number, findingChars: number, withTests = true): FeedbackItem[] {
  const items: FeedbackItem[] = [{ text: `Code review of your previous change found ${r * perRound} defect(s), each confirmed by an independent verifier:` }];
  for (let round = 1; round <= r; round += 1) {
    for (let k = 1; k <= perRound; k += 1) {
      const id = `I${(round - 1) * perRound + k}`;
      const awaiting = round < r;
      const test = withTests && k === 1 ? { attachment: { label: `${id}'s regression test`, path: `pkg/retry/${id.toLowerCase()}_test.go`, content: `package retry\n\n// ${prose(5_000, id)}\nfunc Test${id}(t *testing.T) {}\n` } } : {};
      items.push({ text: `${id} [${awaiting ? "fixed by you, not yet verified by the reviewer" : "open"}] pkg/retry/do.go:${k}: ${prose(findingChars, id)}`, ...(awaiting ? { awaiting: true } : {}), ...test });
    }
  }
  return items;
}

const rulings = (n: number) => Array.from({ length: n }, (_, i) => ({ text: `R${i + 1} on I${i + 1}: review-stands. ${prose(1_200, `R${i + 1}`)}`, decision: "review-stands" }));

const implement = (feedback: FeedbackItem[], plan: DecisionRecord, given = rulings(0)) =>
  fitParts({ feedback, record: plan, ...(given.length > 0 ? { rulings: given } : {}) }, (parts) =>
    implementInstruction(profile, {
      issue: 7,
      plan,
      ...(parts.feedback.length > 0 ? { feedback: parts.feedback } : {}),
      issues: true,
      ...(parts.rulings !== undefined ? { rulings: parts.rulings } : {}),
      ...(parts.rulingsMore !== undefined ? { rulingsMore: parts.rulingsMore } : {}),
      ...(parts.record !== undefined ? { record: parts.record } : {}),
      files: parts.files,
    }),
  );

const fileOf = (spills: Array<{ name: string; text: string }>, stem: string) => spills.find((s) => s.name.startsWith(stem));

describe("fitting the implementer's assignment (fit-assignment.ts)", () => {
  it("sends an assignment that fits exactly as before, with no file", () => {
    const feedback = rounds(1, 2, 300);
    const plan = record(2);
    const fitted = implement(feedback, plan);
    expect(fitted.spills).toEqual([]);
    expect(fitted.text).toBe(implementInstruction(profile, { issue: 7, plan, feedback: feedback.map(feedbackText), issues: true }));
    // The test file inline, fenced, as the graph always sent it.
    expect(fitted.text).toContain("The file:\n```\npackage retry");
  });

  for (const [r, perRound, findingChars, decisions, ruled] of [
    [5, 6, 2_000, 15, 3],
    [10, 8, 3_000, 40, 12],
    [10, 30, 6_000, 200, 60],
  ] as const) {
    it(`stays within the budget after ${r} rounds of ${perRound} findings of ${findingChars} characters, ${decisions} decisions and ${ruled} rulings`, () => {
      const feedback = rounds(r, perRound, findingChars);
      const plan = record(decisions);
      const given = rulings(ruled);
      const whole = implementInstruction(profile, { issue: 7, plan, feedback: feedback.map(feedbackText), issues: true, rulings: given });
      expect(whole.length).toBeGreaterThan(MAX_ASSIGNMENT_CHARS);
      const fitted = implement(feedback, plan, given);
      expect(fitted.text.length).toBeLessThanOrEqual(ASSIGNMENT_BUDGET_CHARS);
      // Every file the assignment carries is named in it, with what it holds.
      for (const s of fitted.spills) expect(fitted.text).toContain(`.graphloom/review/${s.name}: `);
      // The complete feedback, the record and the rulings are files; nothing is lost.
      const all = fileOf(fitted.spills, "fix-feedback-")!.text;
      for (const item of feedback) expect(all).toContain(item.text);
      expect(JSON.parse(fileOf(fitted.spills, "decision-record-")!.text)).toEqual(plan);
      // The rulings stay inline while they fit their share; past it they are a file too.
      const ruledFile = fileOf(fitted.spills, "design-rulings-");
      for (const g of given) expect(ruledFile?.text ?? fitted.text).toContain(g.text);
      // Test files are files of their own, their exact bytes, named after the finding and keeping the extension.
      for (const item of feedback.filter((f) => f.attachment !== undefined)) {
        const spill = fitted.spills.find((s) => s.text === item.attachment!.content)!;
        expect(spill.name).toMatch(/^test-I\d+-[0-9a-f]{8}\.go$/);
        expect(all).toContain(`The file is .graphloom/review/${spill.name}`);
      }
      // This round's findings are what the pass acts on: the first is inlined; earlier rounds' are an index awaiting the reviewer.
      const first = feedback.find((f) => f.awaiting !== true && /^I\d+ \[open\]/.test(f.text))!;
      expect(fitted.text).toContain(first.text.slice(0, 200));
      expect(fitted.text).toContain("waiting for the reviewer to verify them; nothing to do for them in this pass");
      expect(fitted.text).toContain("Implement the fix for");
      expect(fitted.text).toContain("Return the decision-record-v2 result again");
    });
  }

  it("cuts what still does not fit with a note that says where the rest is", () => {
    const feedback = rounds(1, 60, 5_000, false);
    const fitted = implement(feedback, record(4));
    const where = `.graphloom/review/${fileOf(fitted.spills, "fix-feedback-")!.name}`;
    expect(fitted.text.length).toBeLessThanOrEqual(ASSIGNMENT_BUDGET_CHARS);
    expect(fitted.text).toMatch(new RegExp(`… and \\d+ more item\\(s\\) to act on in this pass, in full in ${where.replace(/\./g, "\\.")}`));
    expect(fitted.text).toContain(`the whole item is in ${where})`);
  });

  it("fits the planner's revision the same way", () => {
    const feedback = rounds(10, 8, 3_000);
    const fitted = fitParts({ feedback }, (parts) => planRevisionInstruction(profile, { issue: 7, feedback: parts.feedback, changed: true, files: parts.files }));
    expect(fitted.text.length).toBeLessThanOrEqual(ASSIGNMENT_BUDGET_CHARS);
    expect(fitted.text).toContain("Revise your plan for");
    expect(fitted.text).toContain(`.graphloom/review/${fileOf(fitted.spills, "fix-feedback-")!.name}: every item below in full`);
  });
});

describe("fitting any assignment whole (fitWhole)", () => {
  it("leaves an assignment that fits alone", () => {
    expect(fitWhole("short")).toEqual({ text: "short", spills: [] });
  });

  it("puts a long one in a file, says so first, and keeps its start", () => {
    const long = `Review the change.\n${prose(150_000, "x")}\nReturn the result.`;
    const fitted = fitWhole(long);
    expect(fitted.text.length).toBeLessThanOrEqual(ASSIGNMENT_BUDGET_CHARS);
    expect(fitted.spills).toEqual([{ name: expect.stringMatching(/^assignment-[0-9a-f]{8}\.md$/), text: long }]);
    expect(fitted.text.startsWith(`Your assignment is ${long.length} characters`)).toBe(true);
    expect(fitted.text).toContain(`The complete assignment is the file .graphloom/review/${fitted.spills[0]!.name}`);
    expect(fitted.text).toContain("Review the change.");
    expect(fitted.text).toMatch(/… \(cut here, \d+ characters before the end; read the rest in \.graphloom\/review\/assignment-[0-9a-f]{8}\.md\)$/);
  });
});
