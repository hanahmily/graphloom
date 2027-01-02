// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { MAX_SWEEP_PASSES } from "./constants.js";
import type { PassAspect } from "./ocr.js";
import type { Verdict } from "./review-common.js";

/**
 * What each review pass of the run produced (docs/design-issue-fix-graph.md,
 * "Yield per review pass"), derived from the findings ledger alone
 * (`passYields`, findings.ts): for the round summary, the issues file and its
 * readable copy. Nothing in the graph decides on it.
 */
export interface PassYield {
  round: number;
  /** The change reviewed, by its digest's first characters. */
  candidate: string;
  aspect: PassAspect;
  /** The pass's number in its sweep: the passes of one aspect on one change. */
  pass: number;
  /** A `verification` pass only gives known findings a status: it never counts as discovery. */
  kind: "discovery" | "verification";
  /** Whether the pass covered the change and gave every status it owed. */
  usable: boolean;
  /** The findings it raised first, by the reviewer's category: `bug`, `test` (a test request), anything else. */
  new: { bug: number; test: number; other: number };
  /** The verifier's verdict on those new findings; `none` while it has given none. */
  verdicts: Record<Verdict | "none", number>;
  /** Known findings that came back: one fixed or dismissed earlier and raised again, or one the fixer marked fixed that is still there. */
  reopened: number;
  /** Known open findings it still saw, apart from the reopened ones. */
  stillPresent: number;
  /** On a sweep's latest pass: it found nothing that survived verification (`dry`), or the sweep spent its passes first (`limit`). */
  end?: "dry" | "limit";
}

const total = (y: PassYield): number => y.new.bug + y.new.test + y.new.other;
/** The counts that are not zero, in words. */
const counts = (list: Array<[number, string]>): string => list.filter(([n]) => n > 0).map(([n, word]) => `${n} ${word}`).join(", ");

function describePass(y: PassYield): string {
  const found = total(y);
  const fresh =
    found > 0
      ? `${found} new (${counts([[y.new.bug, "bug"], [y.new.test, "test request"], [y.new.other, "other"]])}; ${counts([[y.verdicts.confirmed, "confirmed"], [y.verdicts.uncertain, "uncertain"], [y.verdicts.refuted, "refuted"], [y.verdicts.none, "not judged"]])})`
      : y.kind === "discovery" ? "0 new" : "";
  const known = counts([[y.reopened, "reopened"], [y.stillPresent, "still present"]]);
  const said = [fresh, known, ...(y.usable ? [] : ["unusable"])].filter((s) => s !== "").join(", ");
  return `#${y.pass} ${said || "nothing open"}`;
}

/** How a sweep ended, in words; nothing while it has not. */
const ended = (y: PassYield | undefined): string => (y?.end === "dry" ? "ended dry" : y?.end === "limit" ? `stopped at the ${MAX_SWEEP_PASSES}-pass limit` : "");

/** One change's passes in a line, sweep by sweep, for the round summary. */
export function yieldText(yields: readonly PassYield[]): string {
  const sweeps = new Map<string, PassYield[]>();
  for (const y of yields) {
    const name = y.kind === "verification" ? "verification" : y.aspect === "all" ? "every aspect" : y.aspect;
    sweeps.set(name, [...(sweeps.get(name) ?? []), y]);
  }
  return [...sweeps].map(([name, mine]) => [`${name} ${mine.map(describePass).join(", ")}`, ended(mine.at(-1))].filter((s) => s !== "").join(", ")).join("; ");
}

/** The run's passes as a markdown table, for issues.md. */
export function yieldRows(yields: readonly PassYield[]): string[] {
  return [
    "| Round | Candidate | Pass | New: bug / test request / other | Confirmed / uncertain / refuted / not judged | Reopened | Still present | Sweep |",
    "|---|---|---|---|---|---|---|---|",
    ...yields.map((y) => {
      const discovery = y.kind === "discovery";
      const found = discovery ? `${y.new.bug} / ${y.new.test} / ${y.new.other}` : "verification only";
      const judged = total(y) > 0 ? `${y.verdicts.confirmed} / ${y.verdicts.uncertain} / ${y.verdicts.refuted} / ${y.verdicts.none}` : "";
      return `| ${y.round} | ${y.candidate} | ${y.aspect} ${y.pass}${y.usable ? "" : " (unusable)"} | ${found} | ${judged} | ${y.reopened} | ${y.stillPresent} | ${ended(y)} |`;
    }),
  ];
}
