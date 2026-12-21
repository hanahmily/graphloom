// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The deterministic repair of a reporter's result before it is validated: problems that code can fix whole, which cost a
 * model call to fix otherwise. Recent runs failed their first pass on the same few things every time (an overview of seven
 * sentences, a change's overview in two sentences, a cite's `symbol` hint that the patch does not contain, an item text over its
 * bound); each is repaired here, without adding or inventing a word: a sentence is dropped or joined, a hint is cleared, a
 * text is cut at a sentence or a word. What is not repairable (a cite outside the hunks, a missing core file cite) still goes back.
 */
import { findFile } from "./cites.js";
import { MAX_ITEM_CHARS, type ReportContext, type ReporterOutput } from "./report.js";

/** The sentences of a text: a sentence end followed by a space and a capital, backtick, quote or bracket ends one. */
export function splitSentences(text: string): string[] {
  const flat = text.replace(/\s+/g, " ").trim();
  const out: string[] = [];
  let from = 0;
  for (const m of flat.matchAll(/[.!?](?=\s+[A-Z`"'(])/g)) {
    out.push(flat.slice(from, m.index + 1).trim());
    from = m.index + 1;
  }
  if (from < flat.length) out.push(flat.slice(from).trim());
  return out.filter((s) => s !== "");
}

/** A text cut to at most `max` characters at the last sentence end, else the last space, else hard. */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  const sentence = Math.max(head.lastIndexOf(". "), head.lastIndexOf("! "), head.lastIndexOf("? "));
  if (sentence > max / 2) return head.slice(0, sentence + 1);
  const space = head.lastIndexOf(" ");
  return `${(space > max / 2 ? head.slice(0, space) : head.slice(0, max - 1)).replace(/[\s,;:]+$/, "")}…`;
}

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
export function repairReporterOutput(output: ReporterOutput, ctx: Pick<ReportContext, "files">): { output: ReporterOutput; repairs: string[] } {
  const repairs: string[] = [];
  const o = structuredClone(output);
  // The overview of the whole change: two to four sentences are asked, more than six fail; keep the first four.
  if (typeof o.overview === "string") {
    const s = splitSentences(o.overview);
    if (s.length > 6) {
      o.overview = s.slice(0, 4).join(" ");
      repairs.push(`the overview had ${s.length} sentences; the first four are kept`);
    }
  }
  // A change's overview is one sentence on one line.
  const seenFeature = new Set<string>();
  (o.whatsNew ?? []).forEach((w, n) => {
    if (typeof w.overview === "string" && (/[\r\n]/.test(w.overview) || splitSentences(w.overview).length > 1)) {
      w.overview = joinSentences(w.overview);
      repairs.push(`what's new ${n + 1}: its overview was more than one sentence; they are joined`);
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
  // An item's text has a bound.
  for (const s of o.sections ?? []) {
    for (const item of s.items ?? []) {
      if (typeof item.text === "string" && item.text.length > MAX_ITEM_CHARS) {
        item.text = cutText(item.text, MAX_ITEM_CHARS);
        repairs.push(`an item of ${s.id} was cut to ${MAX_ITEM_CHARS} characters`);
      }
    }
  }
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
