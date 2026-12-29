// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { emptyExample, glossaryPrompt, glossaryTermsUsed, newcomerProblems, NEWCOMER_PROMPT, CONCISE_PROMPT, termProblems, usesTerm, type Example, type Term } from "../src/kit/concise.js";
import { emptyBriefing } from "../src/kit/briefing.js";
import { copyCheck } from "../src/kit/overlap.js";
import { settleWording, wordingProblems } from "../src/kit/wording.js";
import { repairReporterOutput } from "../src/kit/repair.js";
import { pullFile } from "../src/kit/snapshot.js";
import { reportProblems, type ReporterOutput } from "../src/kit/report.js";

const GLOSSARY = { "liaison node": "The server that accepts a client's writes and passes them on to the nodes that store the data." };
const example = (over: Partial<Example> = {}): Example => ({ ...emptyExample(), kind: "fix", label: "A write after an overload", request: "Write 10 rows to a server that was overloaded a minute ago", beforeResult: "Every write fails with the error 'node unavailable'", result: "The 10 rows are stored", ...over });
const base = () => ({
  purpose: "Writes to a server that was briefly overloaded keep failing. They fail even after it has recovered.",
  overview: "The server is tried again after a short pause. A write then goes through.",
  example: example(),
  readFirst: [{ path: "pkg/a.go", why: "holds the code that retries a failed write" }],
  terms: [] as Term[],
});
const problems = (r: ReturnType<typeof base>): string[] => {
  const p: string[] = [];
  newcomerProblems(r, p);
  return p;
};

describe("what the newcomer rules check", () => {
  it("accepts a plain problem, a worked example with values and a readFirst line that says what the file does", () => {
    expect(problems(base())).toEqual([]);
  });

  it("refuses an example with no real-looking value", () => {
    const r = { ...base(), example: example({ request: "Write some rows to a server", beforeResult: "Every write fails", result: "The rows are stored" }) };
    expect(problems(r).join(" ")).toMatch(/no real-looking value/);
  });

  it("refuses a purpose that opens with the change, and one that is an imperative", () => {
    expect(problems({ ...base(), purpose: "This PR retries a failed write." }).join(" ")).toMatch(/opens with the change/);
    expect(problems({ ...base(), purpose: "Add a retry to the writer." }).join(" ")).toMatch(/opens with the change/);
  });

  it("refuses a sentence of more than 25 words", () => {
    const long = Array.from({ length: 26 }, () => "word").join(" ") + ".";
    expect(problems({ ...base(), overview: long }).join(" ")).toMatch(/the overview has a sentence of 26 words/);
  });

  it("refuses a readFirst line that only names the file", () => {
    expect(problems({ ...base(), readFirst: [{ path: "pkg/a.go", why: "the core" }] }).join(" ")).toMatch(/readFirst 1: the line is 2 words/);
  });

  it("refuses a glossary word of the first page that its sentence does not explain, and accepts it once explained", () => {
    const report = (purpose: string) => ({ ...emptyBriefing(), ...base(), purpose: { text: purpose }, sections: [], notes: [] }) as unknown as ReporterOutput;
    const told = (purpose: string): string => wordingProblems(report(purpose), { files: [], glossary: GLOSSARY }).join(" ");
    expect(told("A liaison node keeps refusing writes. It does so after it has recovered.")).toMatch(/the purpose uses "liaison node", a word of this project: say it in everyday words instead/);
    expect(told("The liaison node, the server that takes in writes, keeps refusing them.")).toBe("");
  });

  it("asks for these once and never refuses a report for them: a long sentence stands when it stays", () => {
    const long = `${Array.from({ length: 26 }, () => "word").join(" ")}.`;
    const report = { ...emptyBriefing(), ...base(), example: emptyExample(), purpose: { text: long }, sections: [], notes: [] } as unknown as ReporterOutput;
    expect(wordingProblems(report, { files: [] }).join(" ")).toMatch(/a sentence of 26 words/);
    expect(reportProblems(report, { sections: [], files: [], facts: [] }).join(" ")).not.toMatch(/sentence of/);
    expect(settleWording(report, { files: [] }).purpose.text).toBe(long);
  });

  it("puts the maintainer's meaning where a part of the change first uses a glossary word, once", () => {
    const part = { text: "t", cites: [], title: "Retries for writes", overview: "The liaison node tries again.", coreFiles: [], feature: "", inherited: false };
    const report = { ...emptyBriefing(), ...base(), whatsNew: [part, { ...part, title: "Another part" }], purpose: { text: "Writes keep failing." }, sections: [], notes: [] } as unknown as ReporterOutput;
    const settled = settleWording(report, { files: [], glossary: GLOSSARY });
    expect(settled.whatsNew.map((w) => w.overview)).toEqual(["The liaison node (The server that accepts a client's writes and passes them on to the nodes that store the data) tries again.", "The liaison node tries again."]);
    expect(settleWording(settled, { files: [], glossary: GLOSSARY })).toEqual(settled);
  });

  it("settles to a report that settling again leaves alone: code said in words may complete a copy, and a meaning may use another glossary word", () => {
    const copies = copyCheck("The write batch returns all pending records to callers.", []);
    const report = (purpose: string) => ({ ...emptyBriefing(), ...base(), purpose: { text: purpose }, sections: [], notes: [] }) as unknown as ReporterOutput;
    const copied = settleWording(report("Callers wait. The writeBatch returns all pending records to callers."), { files: [], copies });
    expect(copied.purpose.text).toBe("Callers wait.");
    expect(settleWording(copied, { files: [], copies })).toEqual(copied);
    const glossary = { liaison: "the memtable keeper", memtable: "the temporary liaison buffer" };
    const told = settleWording(report("The liaison accepts writes."), { files: [], glossary });
    expect(told.purpose.text).toBe("The liaison (the memtable (the temporary liaison buffer) keeper) accepts writes.");
    expect(settleWording(told, { files: [], glossary })).toEqual(told);
  });

  it("names a long or misplaced sentence by its place, never by its words, which may be the description's", () => {
    const long = `${Array.from({ length: 26 }, (_, i) => `term${i}`).join(" ")}.`;
    const said = problems({ ...base(), purpose: `Add a retry. ${long[0]!.toUpperCase()}${long.slice(1)}` }).join(" ");
    expect(said).toMatch(/the purpose has a sentence of 26 words \(its sentence 2\)/);
    expect(said).not.toMatch(/Add a retry|term1/);
  });

  it("refuses a term the page never uses, a repeated one and a meaning that is no sentence", () => {
    const text = "A liaison node keeps refusing writes.";
    const p: string[] = [];
    termProblems([{ term: "bucket", meaning: "A folder of data." }, { term: "liaison node", meaning: "x" }, { term: "Liaison node", meaning: "The server that takes writes in." }], text, p);
    const all = p.join(" | ");
    expect(all).toMatch(/no text of the report uses this term/);
    expect(all).toMatch(/the meaning is 1 words/);
    expect(all).toMatch(/appears twice/);
  });

  it("matches a term as a whole word, with its plural", () => {
    expect(usesTerm("Two liaison nodes failed", "liaison node")).toBe(true);
    expect(usesTerm("the stream-processor", "stream")).toBe(false);
    expect(glossaryTermsUsed("A Liaison Node retries.", GLOSSARY)).toEqual(["liaison node"]);
  });

  it("repair adds the glossary meaning of a term the text uses, and drops a term nothing uses", () => {
    const f = pullFile({ path: "pkg/a.go", status: "modified", previousPath: null, additions: 1, deletions: 0, sha: null, patch: "@@ -1 +1,2 @@\n a\n+b", patchOmitted: false })!;
    const out = { ...base(), purpose: { text: "A liaison node keeps refusing writes. It does so after recovery.", }, terms: [{ term: "bucket", meaning: "A group of stored rows." }] } as unknown as ReporterOutput;
    const { output } = repairReporterOutput(out, { files: [f], glossary: GLOSSARY });
    expect(output.terms.map((t) => t.term)).toEqual(["liaison node"]);
    expect(output.terms[0]!.meaning).toBe(GLOSSARY["liaison node"]);
  });
});

describe("what agents are told", () => {
  it("states the newcomer requirement in the shared prompt and the reporter's", () => {
    for (const t of [NEWCOMER_PROMPT, CONCISE_PROMPT]) {
      expect(t).toMatch(/NEVER seen this project/);
      expect(t).toMatch(/worked example/);
      expect(t).toMatch(/Use everyday words\./);
      expect(t).toMatch(/never by cutting a sentence/);
    }
    expect(CONCISE_PROMPT).toMatch(/"terms"/);
  });

  it("adds the maintainer's glossary only when there is one", () => {
    expect(glossaryPrompt(undefined)).toBe("");
    expect(glossaryPrompt({})).toBe("");
    expect(glossaryPrompt(GLOSSARY)).toMatch(/liaison node: The server that accepts/);
  });
});
