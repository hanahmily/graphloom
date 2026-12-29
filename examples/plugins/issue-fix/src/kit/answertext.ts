// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * An answer as posted text (design §8.5, §9.4): the whole answer, then every citation as a link to the file at the pinned
 * commit of its tree, then the proposal when there is one. The text is kept as parts so that a posted item that must be
 * shortened loses what matters least first (the proposal, then the answer's last sentences, each dropped whole, never cut), with a
 * note that says so and where the whole answer is; a citation link is never dropped without a count.
 */
import { fencedBlocks } from "./escape.js";
import { splitSentences } from "./sentences.js";

const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();

/** The pinned commits citations are linked at; without them a citation is named, not linked. */
export interface GithubPin {
  owner: string;
  repo: string;
  head: string;
  base?: string | undefined;
}

export interface CitationLike {
  path: string;
  start: number;
  end: number;
  tree: string;
}

export interface ProposalLike {
  kind?: string;
  splits?: Array<{ name: string; startLine: number; endLine: number; responsibility: string }>;
  testFile?: string;
  testName?: string;
  cases?: Array<{ input: string; branches: string }>;
  assertion?: string;
}

const encodePath = (p: string): string => p.split("/").map(encodeURIComponent).join("/");

/** The citations as markdown: a link into GitHub at the pinned head or base, a dependency as `name@version` text. */
export function citationLinks(cites: readonly CitationLike[], g: GithubPin | undefined, inventory: ReadonlyArray<{ name: string; version: string }> = []): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const c of cites) {
    if (c.path === "") continue;
    const range = c.start >= 1 ? (c.start === c.end || c.end < c.start ? `:${c.start}` : `:${c.start}-${c.end}`) : "";
    let text: string;
    if (c.tree === "dependency") {
      const dep = inventory.find((d) => c.path.includes(`${d.name}@${d.version}`) || c.path.includes(`/${d.name}/`)) ?? (inventory.length === 1 ? inventory[0] : undefined);
      text = dep !== undefined ? `\`${dep.name}@${dep.version}\` (dependency, \`${c.path}${range}\`)` : `\`${c.path}${range}\` (dependency)`;
    } else {
      const base = c.tree === "base";
      const sha = base ? g?.base : g?.head;
      const label = `\`${c.path}${range}\`${base ? " (base)" : ""}`;
      if (g === undefined || sha === undefined || !/^[0-9a-f]{7,64}$/.test(sha)) text = label;
      else text = `[${label}](https://github.com/${g.owner}/${g.repo}/blob/${sha}/${encodePath(c.path)}${c.start >= 1 ? `#L${c.start}${c.end > c.start ? `-L${c.end}` : ""}` : ""})`;
    }
    if (!seen.has(text)) {
      seen.add(text);
      out.push(text);
    }
  }
  return out;
}

/** The proposal as a review comment's paragraph (the content of the Q&A's proposal line); empty when there is none. */
export function proposalText(p: ProposalLike | undefined): string {
  if (p === undefined) return "";
  if (p.kind === "split" && (p.splits ?? []).length > 0) return `Proposal: split into\n${p.splits!.map((s) => `- \`${s.name}\` (lines ${s.startLine}–${s.endLine}): ${oneLine(s.responsibility)}`).join("\n")}`;
  if (p.kind === "test" && (p.testName ?? "") !== "") {
    const cases = p.cases ?? [];
    return `Proposal: add the test \`${p.testName}\` in \`${p.testFile ?? ""}\`${cases.length > 0 ? `, covering ${cases.map((c) => `${oneLine(c.input)} (${oneLine(c.branches)})`).join("; ")}` : ""}.`;
  }
  if (p.kind === "assertion" && (p.assertion ?? "") !== "") return `Proposal: ${oneLine(p.assertion!)}`;
  return "";
}

/** One posted item as its parts; `composeParts` joins them whole. */
export interface ItemParts {
  /** The question's id (`Q21`): where the whole answer is in the report's Q&A. */
  id: string;
  /** The opening paragraph: the kinds and the question. */
  head: string;
  /** What introduces the answer, such as `Answer (answered)`. */
  label: string;
  answer: string;
  /** The citations, one markdown fragment each. */
  cites: string[];
  proposal: string;
  /** What follows (the questions a merged issue also covers), as a paragraph; `tailIds` names them when it must be dropped. */
  tail?: string;
  tailIds?: string[];
}

const citeParagraph = (cites: readonly string[], dropped: number, where: string): string =>
  cites.length === 0 ? "" : `Citations: ${cites.join(", ")}${dropped > 0 ? `, and ${dropped} more in ${where}` : ""}`;

const join = (xs: ReadonlyArray<string | undefined>): string => xs.filter((x): x is string => x !== undefined && x !== "").join("\n\n");

/** The whole item. */
export const composeParts = (p: ItemParts): string => join([p.head, `${p.label}: ${p.answer}`, citeParagraph(p.cites, 0, ""), p.proposal, p.tail]);

/** The pieces of an answer that can be dropped whole, from the last: its sentences, and each block of code, with the break before each. */
function pieces(text: string): string[] {
  const out: string[] = [];
  const prose = (part: string): void => {
    for (const line of part.split(/(\n+)/)) {
      if (/^\n+$/.test(line)) out.push(line);
      else splitSentences(line).forEach((s, i) => out.push(i === 0 ? s : ` ${s}`));
    }
  };
  let from = 0;
  for (const [s, e] of fencedBlocks(text)) {
    prose(text.slice(from, s));
    out.push(text.slice(s, e));
    from = e;
  }
  prose(text.slice(from));
  return out;
}

/** The longest start of `text` made of whole sentences and whole code blocks that is at most `room` long; empty when not even one fits. */
function wholeStart(text: string, room: number): string {
  const kept = pieces(text);
  while (kept.length > 0 && kept.join("").trimEnd().length > room) kept.pop();
  return kept.join("").trimEnd();
}

/** A text with no parts within `limit`: its last sentences go whole, with a note that says where the rest is. Never cut inside a sentence, so it can stay over. */
export function fitText(text: string, limit: number, id: string): string {
  if (text.length <= limit) return text;
  const note = `(shortened; the rest is in the report, under ${id})`;
  const kept = wholeStart(text, limit - note.length - 1);
  return kept === "" ? text : `${kept} ${note}`;
}

/** What a program printed, as much of it as `max` characters hold in whole lines, with a count of the lines left out. */
export function outputExcerpt(text: string, max: number): string {
  const lines = text.trim().split("\n");
  let n = lines.length;
  while (n > 1 && lines.slice(0, n).join("\n").length > max) n -= 1;
  return `${lines.slice(0, n).join("\n")}${n < lines.length ? `\n… (${lines.length - n} more line${lines.length - n === 1 ? "" : "s"} in the report)` : ""}`;
}

/**
 * The item within `limit` characters when it can be, else as near as it gets, never silently and never inside a sentence: the
 * proposal goes first (replaced by a note), then the answer's last sentences (a note names the whole answer), then all but the
 * first citation links (counted), then a merged issue's list of questions (their ids stay). The opening paragraph is always whole.
 */
export function fitParts(p: ItemParts, limit: number): string {
  const whole = composeParts(p);
  if (whole.length <= limit) return whole;
  const where = `the report's Q&A, ${p.id}`;
  const answerNote = `(answer shortened; the full answer is in ${where})`;
  interface Shape {
    answer: string;
    proposal: string;
    cites: number;
    tail: string | undefined;
  }
  const make = (o: Shape): string => join([p.head, `${p.label}: ${o.answer}`, citeParagraph(p.cites.slice(0, o.cites), p.cites.length - o.cites, where), o.proposal, o.tail]);
  const base: Shape = { answer: p.answer, proposal: p.proposal === "" ? "" : `(proposal omitted; it is in ${where})`, cites: p.cites.length, tail: p.tail };
  if (make(base).length <= limit) return make(base);
  const idsTail = p.tailIds !== undefined ? `Also covers ${p.tailIds.join(", ")} (see ${where}).` : undefined;
  const tails = idsTail !== undefined && p.tail !== undefined ? [p.tail, idsTail] : [p.tail];
  for (const tail of tails) {
    for (let n = p.cites.length; n >= Math.min(1, p.cites.length); n -= 1) {
      const kept = wholeStart(p.answer, limit - make({ ...base, answer: ` ${answerNote}`, cites: n, tail }).length);
      if (kept !== "") return make({ ...base, answer: `${kept} ${answerNote}`, cites: n, tail });
    }
  }
  // Nothing fits with a whole sentence of the answer left: the least that names the issue, its citations and where the answer is.
  return make({ ...base, answer: answerNote, cites: Math.min(1, p.cites.length), tail: idsTail ?? p.tail });
}
