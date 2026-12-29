// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The report a newcomer can read (design §6.14), over every rehearsal scenario of this graph: no text is cut, the first page holds no
 * code, and neither the prelude's prompts nor its report repeats the pull request's description. The aspect reviewers still read it.
 */
import { describe, expect, it } from "vitest";
import { writtenDraftFiles } from "../src/reviewdraft.js";
import { firstPageProblems } from "../src/kit/firstpage.js";
import { copyCheck } from "../src/kit/overlap.js";
import { recordedAppendix, recordedHtml, recordedReport } from "../src/kit/parts.js";
import { CONTEXT_JSON } from "../src/kit/constants.js";
import { LARGE_LIMITS, rehearsal } from "../src/rehearsal.js";
import { BANYANDB, jobsOf, simulate, type Simulation } from "./support.js";

const configOf = (name: string): Record<string, unknown> => (name === "large-pull-request" ? { ...BANYANDB, limits: { ...(BANYANDB.limits as object), ...LARGE_LIMITS } } : BANYANDB);
const run = (name: string): Simulation => simulate({ config: configOf(name), scenarioName: name, maxSteps: 2000 });
/** Every file a run wrote for a person: the prelude's, and those the Draft stage wrote again with the review. */
function filesOf(sim: Simulation): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const report = recordedReport(sim.evidence);
  if (report.state === "read") out.push(["report.json", report.value.json], ["review.md", report.value.markdown]);
  for (const [what, x] of [["review.html", recordedHtml(sim.evidence, false)], ["review-appendix.html", recordedAppendix(sim.evidence, false)]] as const) if (x.state === "read") out.push([what, x.value]);
  const draft = writtenDraftFiles(sim.evidence);
  if (draft.html.state === "read") out.push(["review.html", draft.html.value]);
  if (draft.appendix.state === "read") out.push(["review-appendix.html", draft.appendix.value]);
  return out;
}
const proseOf = (what: string, text: string): string[] => (what.endsWith(".html") ? text.replace(/<style[\s\S]*?<\/style>/g, "").split(/<[^>]+>/) : text.split(/\\n|\n|"/));

describe("every rehearsal scenario's report", () => {
  let pages = 0;
  for (const [name, scenario] of Object.entries(rehearsal(BANYANDB).scenarios)) {
    if (name === "happy") continue;
    it(`${name}: the first page has no code and no cut text, and nothing repeats the description`, () => {
      const sim = run(name);
      const pull = (scenario.reads as unknown as Record<string, Array<{ item: { title: string; body: string } }>>)["graphloom.github/get-pull"]![0]!.item;
      const check = copyCheck(pull.body, [pull.title]);
      for (const j of sim.jobs.filter((x) => x.kind === "agent" && x.stageId === "report")) for (const line of JSON.stringify(j).split(/\\+n/)) expect(check.run(line), `${j.instruction}: ${line.slice(0, 200)}`).toBeUndefined();
      for (const [what, text] of filesOf(sim)) {
        if (what === "review.html") {
          pages += 1;
          expect(firstPageProblems(text)).toEqual([]);
        }
        for (const part of proseOf(what, text)) expect(check.run(part), `${what}: ${part.slice(0, 200)}`).toBeUndefined();
      }
    });
  }

  it("covers the pages of the runs that write one", () => {
    expect(pages).toBeGreaterThan(20);
  });
});

describe("the linked issue and the description", () => {
  const sim = run("linked-issue");

  it("the prelude's agents get the issue the description links, and not the description", () => {
    const agents = [...jobsOf(sim, "Write the change report"), ...jobsOf(sim, "Check the report's claims")];
    expect(agents).toHaveLength(2);
    for (const j of agents) {
      expect(JSON.stringify(j)).not.toContain("paper sketches");
      expect(JSON.stringify(j)).toContain("I have to count hours by hand");
    }
    expect(jobsOf(sim, "Read the linked issue")).toHaveLength(1);
  });

  it("the aspect reviewers read what they read before: the description, and no issue", () => {
    const reviewers = jobsOf(sim, "Review the ");
    expect(reviewers.length).toBeGreaterThanOrEqual(3);
    for (const j of reviewers) {
      expect(JSON.stringify(j)).toContain("paper sketches");
      expect(JSON.stringify(j)).not.toContain("I have to count hours by hand");
    }
  });

  it("no issue is read when the intake review's report is the context: this run writes none of its own", () => {
    const other = run("intake-review");
    expect(JSON.stringify(other.jobs)).toContain(CONTEXT_JSON);
    expect(jobsOf(other, "Read the linked issue")).toHaveLength(0);
  });
});
