// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Whether a GitHub read cut a body it returned (design-executors.md, "Bodies"). Since executor-github 0.10.0 a read
 * returns an issue's or pull request's body, a comment, a review or a review comment whole up to GitHub's own maximum,
 * 65,536 characters, and flags a cut beside the text (`bodyTruncated`, `bodyLength`). An older executor cut every such
 * text at 4,000 characters, appended `…` and said nothing (apache/skywalking#14296 lost its last section that way);
 * a read without the flag whose text has exactly that shape is taken as cut too, its whole length unknown. A graph
 * reports a cut text as cut and never acts on its prefix as if it were the whole.
 */

/** GitHub's maximum for a body, in characters: what a read since executor-github 0.10.0 returns whole. */
export const GITHUB_MAX_BODY_CHARS = 65_536;
/** Where an executor-github before 0.10.0 cut a body, silently. */
export const LEGACY_BODY_CUT_CHARS = 4_000;

/** A cut a read made: the characters of the text it kept, and the whole text's length (null when the read did not say). */
export interface TextCut {
  shown: number;
  length: number | null;
}

/**
 * The cut a read's item made of its `field` (`body`, or `message` for a commit), or undefined when the text is whole.
 * `item` is the executor's item as recorded (`bodyTruncated`/`bodyLength`, `messageTruncated`/`messageLength`).
 */
export function textCut(item: Record<string, unknown>, field: "body" | "message" = "body"): TextCut | undefined {
  const text = typeof item[field] === "string" ? (item[field] as string) : "";
  const flag = item[`${field}Truncated`];
  const length = item[`${field}Length`];
  const shown = text.endsWith("…") ? text.length - 1 : text.length;
  if (flag === true) return { shown, length: typeof length === "number" && Number.isInteger(length) && length >= 0 ? length : null };
  if (flag === undefined && text.length === LEGACY_BODY_CUT_CHARS + 1 && text.endsWith("…")) return { shown: LEGACY_BODY_CUT_CHARS, length: null };
  return undefined;
}

/** A cut in words: "cut at 4,000 characters of 5,640" (or "of an unknown length"). */
export function describeCut(cut: TextCut): string {
  const n = (x: number): string => x.toLocaleString("en-US");
  const whole = cut.length !== null ? `${n(cut.length)} (${n(Math.max(0, cut.length - cut.shown))} characters missing)` : "an unknown length (an executor-github before 0.10.0 cut it silently)";
  return `cut at ${n(cut.shown)} characters of ${whole}`;
}
