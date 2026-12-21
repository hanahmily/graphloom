// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { diagramInputFor, MIN_MACHINE_TRANSITIONS } from "../src/diagramplan.js";
import type { DiagramInput } from "../src/kit/diagrams.js";
import { cutText, joinSentences, repairReporterOutput, splitSentences } from "../src/kit/repair.js";
import { MAX_ITEM_CHARS, type ReporterOutput } from "../src/kit/report.js";
import { BANYANDB, jobsOf, simulate } from "./support.js";

const file = { path: "a/b.go", previousPath: null, parsed: { lines: [{ text: "func filterColumn() {}" }] } };
const ctx = { files: [file] } as never;
const out = (over: Record<string, unknown>): ReporterOutput =>
  ({ purpose: { text: "", source: "inferred", quote: "" }, overview: "One. Two.", sections: [], notes: [], whatsNew: [], features: [], check: { surfaces: [], behavior: [], compatibility: [], risks: [], tests: [] }, areas: [], ...over }) as unknown as ReporterOutput;

describe("what code repairs in a reporter's result, so no model call is spent on it", () => {
  it("sentences end at a space and a capital, never inside a file name", () => {
    expect(splitSentences("It edits mcp/src/query/validation.ts and then stops. The next one runs.")).toEqual(["It edits mcp/src/query/validation.ts and then stops.", "The next one runs."]);
    expect(joinSentences("Before, it rejected the marker. Now a scanner skips quotes.")).toBe("Before, it rejected the marker; now a scanner skips quotes.");
    expect(joinSentences("Before this. BydbQL now scans.")).toBe("Before this; BydbQL now scans.");
    expect(cutText("A short sentence that is more than half the bound. A second sentence that crosses it.", 60)).toBe("A short sentence that is more than half the bound.");
    expect(cutText("x".repeat(30) + " " + "y".repeat(30), 40).length).toBeLessThanOrEqual(40);
  });

  it("an overview of seven sentences keeps four; a change's two sentences become one; a symbol hint the patch lacks is cleared", () => {
    const seven = Array.from({ length: 7 }, (_, i) => `Sentence number ${i + 1} says something.`).join(" ");
    const w = { text: "t", cites: [{ path: "a/b.go", side: "head", start: 1, end: 1, symbol: "compileOrder" }, { path: "a/b.go", side: "head", start: 1, end: 1, symbol: "filterColumn" }], title: "T", overview: "Before it failed. Now it works.", coreFiles: ["a/b.go"], feature: "" };
    const r = repairReporterOutput(out({ overview: seven, whatsNew: [w] }), ctx);
    expect(splitSentences(r.output.overview)).toHaveLength(4);
    expect(r.output.whatsNew[0]!.overview).toBe("Before it failed; now it works.");
    expect(r.output.whatsNew[0]!.cites.map((c) => c.symbol)).toEqual(["", "filterColumn"]);
    expect(r.repairs).toHaveLength(3);
  });

  it("an item over its bound is cut, a feature named by two changes is kept by the first, a core file no cite names is left out", () => {
    const cite = { path: "a/b.go", side: "head", start: 1, end: 1, symbol: "" };
    const w = (feature: string, core: string[]) => ({ text: "t", cites: [cite], title: "T", overview: "One sentence.", coreFiles: core, feature });
    const long = `${"A sentence that fills the line. ".repeat(30)}`;
    const r = repairReporterOutput(out({ whatsNew: [w("F1", ["a/b.go", "c/d.go"]), w("F1", ["a/b.go"])], sections: [{ id: "features", none: false, items: [{ text: long }] }] }), { files: [file, { path: "c/d.go", previousPath: null, parsed: { lines: [] } }] } as never);
    expect(r.output.whatsNew.map((x) => x.feature)).toEqual(["F1", ""]);
    expect(r.output.whatsNew[0]!.coreFiles).toEqual(["a/b.go"]);
    expect(r.output.sections[0]!.items[0]!.text.length).toBeLessThanOrEqual(MAX_ITEM_CHARS);
  });

  it("a result that needs no repair comes back unchanged, and the input is never mutated", () => {
    const input = out({ overview: "One. Two." });
    const before = JSON.stringify(input);
    const r = repairReporterOutput(input, ctx);
    expect(r.repairs).toEqual([]);
    expect(JSON.stringify(r.output)).toBe(before);
    repairReporterOutput(out({ overview: Array.from({ length: 8 }, () => "Word here.").join(" ") }), ctx);
    expect(JSON.stringify(input)).toBe(before);
  });
});

describe("the diagram job runs only for a picture worth drawing", () => {
  const feature = { id: "F1", name: "n", summary: "s", stages: [{ id: "a" }, { id: "b" }], flows: [{ from: "a", to: "b" }] };
  const machine = { id: "state:R1:x", item: "R1", entry: { name: "x", transitions: [{}, {}] } };
  const flag = { id: "state:R1:y", item: "R1", entry: { name: "y", transitions: [{}] } };
  const input = { features: [feature], states: [machine, flag] } as unknown as DiagramInput;

  it("a fix draws no data flow; a feature or an unsure kind does; a lifecycle with fewer than two transitions is text", () => {
    expect(MIN_MACHINE_TRANSITIONS).toBe(2);
    expect(diagramInputFor(input, "fix").features).toEqual([]);
    expect(diagramInputFor(input, "feature").features).toHaveLength(1);
    expect(diagramInputFor(input, "mixed").features).toHaveLength(1);
    expect(diagramInputFor(input, "fix").states.map((s) => s.id)).toEqual(["state:R1:x"]);
    expect(diagramInputFor({ features: [{ ...feature, flows: [] }], states: [] } as unknown as DiagramInput, "feature").features).toEqual([]);
  });

  it("in a run: a clean fix dispatches no diagrammer job; a feature with a feature data path still does", () => {
    const fix = simulate({ config: BANYANDB, scenarioName: "bug-fix-clean", maxSteps: 900, through: "end" });
    expect(jobsOf(fix, "Draw the features")).toHaveLength(0);
    const feat = simulate({ config: BANYANDB, scenarioName: "diagram-corrected", maxSteps: 900, through: "end" });
    expect(jobsOf(feat, "Draw the features").length).toBeGreaterThanOrEqual(1);
  });
});
