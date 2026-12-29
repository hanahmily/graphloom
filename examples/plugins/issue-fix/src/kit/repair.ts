// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The deterministic repair of a reporter's result before it is validated: problems that code can fix whole, which cost a
 * model call to fix otherwise. Recent runs failed their first pass on the same few things every time (a change's overview in two
 * sentences, a cite's `symbol` hint that the patch does not contain); each is repaired here, without adding or inventing a word:
 * sentences are joined, a hint is cleared. No sentence is dropped or cut: a text over its length goes back to its writer once
 * (`wording.ts`), and is shown whole when it stays so. What is not repairable (a cite outside the hunks) goes back.
 */
import { findFile } from "./cites.js";
import { MAX_EXAMPLE_INPUT_CHARS, MAX_EXAMPLE_OUTPUT_CHARS, MAX_READ_FIRST, MAX_TERMS, glossaryTermsUsed, newcomerText, usesTerm } from "./concise.js";
import { restOf, type ReportContext, type ReporterOutput } from "./report.js";
import { splitSentences } from "./sentences.js";

/** Two sentences of one change as one: joined with a semicolon, the second one's first word lower-cased unless it is a name. */
export function joinSentences(text: string): string {
  const parts = splitSentences(text);
  if (parts.length < 2) return text.replace(/\s*[\r\n]+\s*/g, " ").trim();
  return parts
    .map((p, i) => {
      const s = i < parts.length - 1 ? p.replace(/[.!?]+$/, "") : p;
      return i === 0 ? s : /^[A-Z][a-z]+(?![A-Za-z0-9_])/.test(s) && !/^(I|A)\b/.test(s) ? `${s[0]!.toLowerCase()}${s.slice(1)}` : s;
    })
    .join("; ");
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * `output` with the repairable problems repaired, and what was repaired in words. The input is not changed; a result that is
 * not shaped as a report is returned as it came.
 */
export function repairReporterOutput(output: ReporterOutput, ctx: Pick<ReportContext, "files"> & { stacked?: boolean; glossary?: ReportContext["glossary"] }): { output: ReporterOutput; repairs: string[] } {
  const repairs: string[] = [];
  const o = structuredClone(output);
  // The example's texts are quotes, code of the diff: one over its bound ends at the last whole line that fits, or at the bound (the rest is still a quote of the same lines).
  if (o.example !== undefined && typeof o.example === "object") {
    const e = o.example;
    const fit = (name: "input" | "before" | "after", max: number): void => {
      if (typeof e[name] === "string" && e[name].length > max) {
        const head = e[name].slice(0, max);
        e[name] = (head.lastIndexOf("\n") > 0 ? head.slice(0, head.lastIndexOf("\n")) : head).trimEnd();
        repairs.push(`the quoted code of the example's ${name} was shortened to ${max} characters`);
      }
    };
    fit("input", MAX_EXAMPLE_INPUT_CHARS);
    fit("before", MAX_EXAMPLE_OUTPUT_CHARS);
    fit("after", MAX_EXAMPLE_OUTPUT_CHARS);
  }
  // At most MAX_READ_FIRST files to read first, each with one line.
  if (Array.isArray(o.readFirst)) {
    if (o.readFirst.length > MAX_READ_FIRST) {
      repairs.push(`readFirst had ${o.readFirst.length} files; the first ${MAX_READ_FIRST} are kept`);
      o.readFirst = o.readFirst.slice(0, MAX_READ_FIRST);
    }
    for (const r of o.readFirst) {
      if (typeof r.why === "string") r.why = r.why.replace(/\s*[\r\n]+\s*/g, " ");
    }
  }
  // The terms (concise.ts): a term no text of the report uses is dropped, a repeated one is merged, and a glossary term the text uses
  // and the reporter did not explain is added with the maintainer's own meaning: code settles it, so no model call is spent on it.
  if (Array.isArray(o.terms) || ctx.glossary !== undefined) {
    const text = newcomerText({ purpose: o.purpose?.text, overview: o.overview, example: o.example, readFirst: Array.isArray(o.readFirst) ? o.readFirst : [], rest: restOf(o) });
    const kept: typeof o.terms = [];
    for (const t of Array.isArray(o.terms) ? o.terms : []) {
      if (typeof t?.term !== "string" || typeof t.meaning !== "string") continue;
      if (!usesTerm(text, t.term)) { repairs.push(`the term ${JSON.stringify(t.term.slice(0, 40))} is used nowhere in the report; it was dropped`); continue; }
      if (kept.some((k) => k.term.trim().toLowerCase() === t.term.trim().toLowerCase())) { repairs.push(`the term ${JSON.stringify(t.term.slice(0, 40))} appeared twice; the first was kept`); continue; }
      kept.push(t);
    }
    for (const term of glossaryTermsUsed(text, ctx.glossary)) {
      if (kept.some((k) => usesTerm(term, k.term) || usesTerm(k.term, term))) continue;
      kept.push({ term, meaning: ctx.glossary![term]!.replace(/\s+/g, " ").trim() });
      repairs.push(`the glossary term ${JSON.stringify(term)} is used in the report; its meaning was added`);
    }
    if (kept.length > MAX_TERMS) { repairs.push(`terms had ${kept.length} entries; the first ${MAX_TERMS} are kept`); kept.length = MAX_TERMS; }
    o.terms = kept;
  }
  // A change's overview is one sentence on one line.
  const seenFeature = new Set<string>();
  (o.whatsNew ?? []).forEach((w, n) => {
    if (typeof w.overview === "string" && (/[\r\n]/.test(w.overview) || splitSentences(w.overview).length > 1)) {
      w.overview = joinSentences(w.overview);
      repairs.push(`what's new ${n + 1}: its overview was more than one sentence; they are joined`);
    }
    // A change is inherited only from a pull request this one is stacked on.
    if (w.inherited === true && ctx.stacked !== true) {
      w.inherited = false;
      repairs.push(`what's new ${n + 1}: marked inherited with no stack found; cleared`);
    }
    // A feature's diagram belongs to one change.
    if (typeof w.feature === "string" && w.feature !== "") {
      if (seenFeature.has(w.feature)) {
        repairs.push(`what's new ${n + 1}: the feature ${w.feature} is named by an earlier change; it is cleared here`);
        w.feature = "";
      } else seenFeature.add(w.feature);
    }
    // A core file no cite of the entry names is left out, when another core file remains.
    if (Array.isArray(w.coreFiles) && Array.isArray(w.cites)) {
      const named = (p: string): boolean => w.cites.some((c) => findFile(ctx.files, c.path) === findFile(ctx.files, p) && findFile(ctx.files, p) !== undefined);
      const kept = w.coreFiles.filter(named);
      if (kept.length > 0 && kept.length < w.coreFiles.length) {
        repairs.push(`what's new ${n + 1}: ${w.coreFiles.length - kept.length} core file(s) no cite names were left out`);
        w.coreFiles = kept;
      }
    }
  });
  // A cite's `symbol` is a hint: one the file's patch does not contain is cleared (the cite's lines stand).
  let cleared = 0;
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (isObject(v)) {
      if (typeof v.path === "string" && typeof v.symbol === "string" && v.symbol !== "" && typeof v.start === "number") {
        const file = findFile(ctx.files, v.path);
        if (file !== undefined && !file.parsed.lines.some((l) => l.text.includes(v.symbol as string))) {
          v.symbol = "";
          cleared += 1;
        }
      }
      Object.values(v).forEach(walk);
    }
  };
  walk(o);
  if (cleared > 0) repairs.push(`${cleared} cite symbol hint(s) the patch does not contain were cleared`);
  return { output: o, repairs };
}
