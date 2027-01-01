// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * What an acceptance reader's judgement rests on, checked without a model (docs/design-issue-fix-graph.md, "Evidence of
 * an acceptance judgement"): every quoted line against the delivered revision, every exclusion against the issue, the
 * operator's words or a ruling, and every cited check against the controller's own run of it on the delivered change.
 * A quote or an exclusion that does not hold makes the read unusable. A met item whose check did not pass there, or a
 * behavioral one with no such check, is `unverified`: reported, never counted as met.
 */
import { namesTest } from "./acceptance.js";
import type { AcceptanceItem } from "./delivery-acceptance.js";
import { checkQuotes, clip, observablePath, quoteInText, type FileIndex } from "./review-common.js";

/** The path of a quote taken from the pull request body the run wrote, which is no file of the change. */
export const BODY_QUOTE = "pull request body";

/** One pinned check and what the controller's run of it on the current candidate says (validators.ts `observedChecks`). */
export interface ObservedCheck {
  id: string;
  label: string;
  status: "passed" | "failed" | "not run";
  /** Why it failed, or when it runs. */
  detail?: string;
  /** What a pass shows of behaviour: the one test it runs, tests the change or the repository declares, its own report, or nothing. */
  shows: { test: string } | "suite" | "report" | "nothing";
}

export const checkLine = (c: ObservedCheck): string => `${c.label}: ${{ passed: "passed", failed: `FAILED ${c.detail ?? ""}`, "not run": `not run${c.detail !== undefined ? ` (${c.detail})` : ""}` }[c.status]}`;

/** A text an exclusion may quote, by the name the reader gives it. */
export interface ExclusionSource {
  source: string;
  text: string;
}

export interface CheckedAcceptance {
  /** The items: a met one without its proof turned `unverified`, any other met one with the proof it has, and `problem` on one whose evidence does not hold. */
  items: AcceptanceItem[];
  /** Files still to observe on the delivered change. */
  observe: string[];
}

/** The quote is a whole line of the text, its list mark aside: what a quote too short to match anywhere else must be. */
const wholeLine = (quote: string, lines: readonly string[]): boolean => {
  const bare = (s: string): string => s.replace(/\s+/g, " ").trim().replace(/^(?:[-*+]|\d+\.) /, "");
  return bare(quote) !== "" && lines.some((l) => bare(l) === bare(quote));
};

type Citation = NonNullable<AcceptanceItem["tests"]>[number];

export function checkAcceptance(
  items: readonly AcceptanceItem[],
  args: { digest: string | undefined; files: FileIndex; checks: readonly ObservedCheck[]; exclusions: readonly ExclusionSource[]; body?: string },
): CheckedAcceptance {
  const observe = new Set<string>();

  /** Why a cited check does not show the item on the delivered change; undefined when it does, or when its file is still to observe. */
  const gapOf = (t: Citation, behavioral: boolean): string | undefined => {
    const check = args.checks.find((c) => c.id === t.check);
    if (check === undefined) return `the controller runs no check ${JSON.stringify(t.check)}`;
    if (check.status !== "passed") return `${check.id} ${check.status === "failed" ? "failed" : "did not run"} on the delivered change`;
    if (check.shows === "nothing") return behavioral ? `${check.id} runs no test` : undefined;
    if (typeof check.shows === "object") return t.name === "" || t.name === check.shows.test ? undefined : `${check.id} runs only the test ${check.shows.test}, not ${t.name}`;
    if (t.file === "" || t.name === "") return check.shows === "suite" || t.file !== t.name ? `${check.id} is cited without the test that shows it` : undefined;
    if (!observablePath(t.file)) return `the test file ${t.file} cannot be read`;
    const text = args.files.get(`${args.digest ?? ""}\n${t.file}`);
    if (text === undefined) {
      observe.add(t.file);
      return undefined;
    }
    return namesTest(text, t.name, t.file) ? undefined : `${t.file} has no test ${JSON.stringify(t.name)} outside its comments`;
  };

  /** The quoted lines and the exclusion that do not hold. */
  const problemsOf = (item: AcceptanceItem): string[] => {
    const problems: string[] = [];
    for (const q of item.quotes!) {
      if (q.path === BODY_QUOTE) {
        if (!quoteInText(q.text, args.body ?? "")) problems.push(`the pull request body does not hold: ${clip(q.text, 160)}`);
        continue;
      }
      const match = checkQuotes([q], args.digest, args.files);
      if (Array.isArray(match)) match.forEach((p) => observe.add(p));
      else if (match === "mismatch" && !wholeLine(q.text, (args.files.get(`${args.digest ?? ""}\n${q.path}`) ?? "").split("\n").slice(Math.max(0, q.line - 4), Math.max(0, q.line + 3)))) problems.push(`${clip(q.path, 200)}:${q.line} does not hold: ${clip(q.text, 160)}`);
    }
    if (item.verdict === "out-of-scope") {
      const text = args.exclusions.find((s) => s.source === item.source)?.text;
      if (text === undefined) problems.push(`its exclusion names ${JSON.stringify(clip(item.source ?? "", 80))}, which is none of ${args.exclusions.map((s) => s.source).join(", ")}`);
      else if (!quoteInText(item.sourceQuote ?? "", text) && !wholeLine(item.sourceQuote ?? "", text.split("\n"))) problems.push(`its exclusion is not in ${item.source}: ${clip(item.sourceQuote || "(no quote)", 160)}`);
    }
    if (item.verdict === "met" && item.quotes!.length === 0 && item.tests!.length === 0) problems.push("met with no quoted line and no check");
    return problems;
  };

  const checked = items.map((item): AcceptanceItem => {
    // A read under the result contract before 0.48.0 carries no evidence to check; an inconclusive item judged nothing.
    if (item.quotes === undefined || item.verdict === "inconclusive") return item;
    const problems = problemsOf(item);
    if (problems.length > 0) return { ...item, problem: problems.join("; ") };
    if (item.verdict !== "met") return item;
    const gaps = item.tests!.map((t) => gapOf(t, item.behavioral === true));
    if (gaps.includes(undefined)) return { ...item, proof: "executed" };
    if (item.behavioral !== true && item.quotes.length > 0) return { ...item, proof: "source" };
    return { ...item, verdict: "unverified", evidence: `${gaps.length > 0 ? gaps.join("; ") : "only the source was read, no check the controller ran shows the behaviour"}. The reader: ${item.evidence}` };
  });
  return { items: checked, observe: [...observe] };
}

/** How many unverified items the run's result names. */
const MAX_NAMED = 5;
/** How many the pull request body lists. */
const MAX_BODY_ITEMS = 20;

/** The acceptance read in the run's result: what is met and on what proof, what the issue excludes, and what nothing proves. */
export function acceptanceSummary(items: readonly AcceptanceItem[]): string {
  const of = (verdict: AcceptanceItem["verdict"]) => items.filter((i) => i.verdict === verdict);
  const met = of("met");
  const executed = met.filter((i) => i.proof === "executed").length;
  const source = met.filter((i) => i.proof === "source").length;
  const outside = of("out-of-scope").length;
  const unverified = of("unverified");
  return [
    `acceptance: ${met.length} met${executed + source > 0 ? ` (${executed} by a check the controller ran, ${source} from the source alone)` : ""}`,
    ...(outside > 0 ? [`${outside} out of scope by the issue or a decision`] : []),
    ...(unverified.length > 0
      ? [`${unverified.length} UNVERIFIED, not counted as met: ${unverified.slice(0, MAX_NAMED).map((i) => `${clip(i.requirement, 160)} (${clip(i.evidence, 200)})`).join("; ")}${unverified.length > MAX_NAMED ? `; and ${unverified.length - MAX_NAMED} more` : ""}`]
      : []),
  ].join(", ");
}

/** The pull request body's section on what nothing proves; empty when there is nothing. */
export function unverifiedSection(items: readonly AcceptanceItem[]): string[] {
  const unverified = items.filter((i) => i.verdict === "unverified");
  if (unverified.length === 0) return [];
  const line = (text: string, max: number): string => clip(text.replace(/\s+/g, " "), max);
  return [
    "",
    "## Not verified",
    "",
    "No check of this run shows these requirements of the issue:",
    "",
    ...unverified.slice(0, MAX_BODY_ITEMS).map((i) => `- ${line(i.requirement, 300)}: ${line(i.evidence, 400)}`),
    ...(unverified.length > MAX_BODY_ITEMS ? [`- and ${unverified.length - MAX_BODY_ITEMS} more`] : []),
  ];
}
