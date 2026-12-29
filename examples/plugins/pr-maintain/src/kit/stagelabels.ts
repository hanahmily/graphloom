// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The stage-label transition a review graph makes when its result is final (docs/design-pr-triage-loop.md §6): one guarded write by
 * `graphloom.github/transition-stage-label`, bound to the head the run reviewed, which replaces the pull request's one `gl:` stage
 * label and leaves every other label alone. Off unless the profile's `stageLabels.transition` is true. The graph decides the target
 * from its own result (the intake review: nothing open → `gl:code-review`, an open N1 → `gl:needs-maintainer`, else
 * `gl:awaiting-author`); this module owns what is shared: the profile key, the job, and reading its outcome from the evidence.
 * A label is touched only after the review the run posts is on the pull request and recorded, never when the run did not finish.
 */
import { executorFailureOf, type EvidenceRecord, type ExecutorPin, type JobSpec } from "@graphloom/sdk";
import { isObject, producer } from "./evidence.js";

export const TRANSITION_STAGE_LABEL: ExecutorPin = { id: "graphloom.github/transition-stage-label", version: "1" };

export const STAGE_INTAKE_REVIEW = "gl:intake-review";
export const STAGE_CODE_REVIEW = "gl:code-review";
export const STAGE_AWAITING_AUTHOR = "gl:awaiting-author";
export const STAGE_NEEDS_MAINTAINER = "gl:needs-maintainer";
/** The stage label of a pull request the maintainer judged invalid (the intake review's `pr-validity` decision): the profile's `stageLabels.invalid` names another. */
export const STAGE_INVALID = "gl:invalid";

/** The profile's `stageLabels`: whether a finished run moves the pull request's stage label (default off). */
export interface StageLabelsConfig {
  transition: boolean;
  /**
   * Whether a finished run removes the label that triggered it (`gl:intake-review`, `gl:code-review`): reviews start only when the
   * maintainer labels a pull request, and the run consumes the label once its review is posted, so a push or a restart never
   * triggers it again and no review chains into the next. Exclusive with `transition`.
   */
  consume: boolean;
  /** The label a pull request the maintainer judged invalid moves to (`gl:` and a name; absent: `gl:invalid`). Not read by a graph that has no such decision. */
  invalid?: string;
}

const INVALID_LABEL = /^gl:[a-z0-9][a-z0-9-]{0,48}$/;
/** The stage label a pull request judged invalid moves to. */
export const invalidLabel = (c: Pick<StageLabelsConfig, "invalid">): string => c.invalid ?? STAGE_INVALID;

/** The longest a transition is tried again after a failed attempt before the supervisor is asked. */
export const MAX_TRANSITION_ATTEMPTS = 3;

/** `stageLabels` as the profile states it, or `undefined` with the problem. */
export function parseStageLabels(raw: unknown): StageLabelsConfig | { problem: string } {
  if (raw === undefined) return { transition: false, consume: false };
  if (!isObject(raw)) return { problem: "stageLabels must be an object, such as { \"consume\": true }" };
  for (const key of Object.keys(raw)) if (key !== "transition" && key !== "consume" && key !== "invalid") return { problem: `stageLabels.${key} is not a field; the keys are transition, consume and invalid` };
  if (raw.invalid !== undefined && (typeof raw.invalid !== "string" || !INVALID_LABEL.test(raw.invalid))) return { problem: "stageLabels.invalid must be a stage label such as \"gl:invalid\": gl: and a lower-case name" };
  if (raw.transition !== undefined && typeof raw.transition !== "boolean") return { problem: "stageLabels.transition must be true or false" };
  if (raw.consume !== undefined && typeof raw.consume !== "boolean") return { problem: "stageLabels.consume must be true or false" };
  if (raw.transition === true && raw.consume === true) return { problem: "stageLabels.transition and stageLabels.consume are exclusive: a run either moves the label to the next stage or removes the label that triggered it" };
  return { transition: raw.transition === true, consume: raw.consume === true, ...(raw.invalid !== undefined ? { invalid: raw.invalid } : {}) };
}

/** The key the executor reconciles a transition by: the head and the target, so a retry is the same write. */
export const transitionKey = (graph: string, head: string, to: string): string => `${graph}-${head.slice(0, 12)}-${to === "" ? "consumed" : to.replace(/^gl:/, "")}`;

/**
 * The one write: move `from` (the label the loop consumed) to `to`, bound to `pr.head`; an empty `to` removes `from` (the consumed
 * trigger label). `reviewedHead` is the head the run reviewed when `pr.head` is a later head that is the same change (a base merge,
 * kit/samechange.ts): the idempotency key stays the reviewed head's, so a retry is the same write.
 */
export function transitionJob(stageId: string, pr: { owner: string; repo: string; number: number; head: string }, graph: string, from: string, to: string, reviewedHead: string = pr.head): JobSpec {
  const bound = `bound to head ${pr.head.slice(0, 12)}${reviewedHead !== pr.head ? ` (the reviewed ${reviewedHead.slice(0, 12)} plus a merge of the base branch)` : ""}`;
  return {
    stageId,
    kind: "command",
    purpose: "diagnostic",
    effect: "write",
    instruction: to === "" ? `Remove ${from} from pull request #${pr.number}, ${bound}` : `Move pull request #${pr.number} from ${from || "no stage label"} to ${to}, ${bound}`,
    executor: TRANSITION_STAGE_LABEL,
    input: { owner: pr.owner, repo: pr.repo, number: pr.number, from, to, expectedHead: pr.head, idempotencyKey: transitionKey(graph, reviewedHead, to) },
    onFailure: "return",
  };
}

export type TransitionState =
  /** No attempt yet (or the last one failed with attempts left): dispatch it. */
  | { state: "write"; attempts: number }
  /** The label is `to` now (updated, or already so). */
  | { state: "moved"; outcome: "updated" | "reconciled"; ref: string }
  /** The pull request moved past the head: no label was written. */
  | { state: "stale"; ref: string }
  /** Someone else changed the stage label: no label was written. */
  | { state: "changed"; ref: string; labels: string }
  | { state: "failed"; reason: string; refs: string[] };

/** Where the transition stands, from this stage's evidence. */
export function transitionState(evidence: readonly EvidenceRecord[], stageId: string): TransitionState {
  const mine = evidence.filter((e) => {
    const p = producer(e);
    return p?.executorId === TRANSITION_STAGE_LABEL.id && p.stageId === stageId;
  });
  const last = mine.at(-1);
  if (last === undefined) return { state: "write", attempts: 0 };
  const github = isObject(last.payload) && isObject(last.payload.github) ? last.payload.github : undefined;
  const outcome = typeof github?.outcome === "string" ? github.outcome : undefined;
  if (outcome === "updated" || outcome === "reconciled") return { state: "moved", outcome, ref: last.ref };
  if (outcome === "stale") return { state: "stale", ref: last.ref };
  if (outcome === "moved") {
    const labels = Array.isArray(github?.stageLabels) ? (github.stageLabels as unknown[]).map(String).join(", ") : "";
    return { state: "changed", ref: last.ref, labels };
  }
  const why = executorFailureOf(last)?.summary ?? `the transition ended ${outcome ?? "without an outcome"}`;
  if (mine.length >= MAX_TRANSITION_ATTEMPTS) return { state: "failed", reason: `${mine.length} attempts to move the stage label did not complete: ${why}`, refs: mine.map((e) => e.ref) };
  return { state: "write", attempts: mine.length };
}

/** The profile's `loop` for the intake review (docs/design-pr-triage-loop.md §2): whose pull requests the loop leaves alone, and which it never reviews. */
export interface ReviewLoop {
  /** The maintainer's login: their own pull requests are not reviewed, unless `includeAuthor`. */
  author: string;
  includeAuthor?: boolean;
  /** Path globs of document files: a pull request every changed file of which matches is never reviewed (the design documents). */
  documents?: string[];
}

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const isGlob = (g: unknown): g is string =>
  typeof g === "string" && g.length > 0 && g.length <= 200 && !g.startsWith("/") && !g.endsWith("/") && !g.split("/").some((part) => part === ".." || part === "." || part === "");

/** `loop` as the profile states it, or the problem. */
export function parseReviewLoop(raw: unknown): ReviewLoop | undefined | { problem: string } {
  if (raw === undefined) return undefined;
  if (!isObject(raw)) return { problem: 'loop must be an object such as { "author": "<login>" }' };
  for (const key of Object.keys(raw)) if (!["author", "includeAuthor", "documents"].includes(key)) return { problem: `loop.${key} is not a field; the fields are author, includeAuthor, documents` };
  if (typeof raw.author !== "string" || !LOGIN.test(raw.author)) return { problem: "loop.author is required: the maintainer's GitHub login, whose own pull requests the loop does not review" };
  if (raw.includeAuthor !== undefined && typeof raw.includeAuthor !== "boolean") return { problem: "loop.includeAuthor must be true or false" };
  if (raw.documents !== undefined) {
    if (!Array.isArray(raw.documents) || raw.documents.length === 0 || raw.documents.length > 32 || !raw.documents.every(isGlob)) return { problem: 'loop.documents must list 1 to 32 repository-relative path globs, such as ["docs/design/**"]' };
  }
  return { author: raw.author, ...(raw.includeAuthor !== undefined ? { includeAuthor: raw.includeAuthor } : {}), ...(raw.documents !== undefined ? { documents: [...(raw.documents as string[])] } : {}) };
}

/** The stage labels, lower case. */
export const STAGE_LABELS: readonly string[] = [STAGE_INTAKE_REVIEW, STAGE_CODE_REVIEW, STAGE_AWAITING_AUTHOR, STAGE_NEEDS_MAINTAINER, "gl:review-passed"];
