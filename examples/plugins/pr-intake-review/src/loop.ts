// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Which pull requests the intake-review loop starts (docs/design-pr-triage-loop.md §2): the open, non-draft ones the maintainer
 * labelled `gl:intake-review`, selected by the review kit's shared hook (kit/reviewloop.ts). Subject
 * `design:<owner>/<repo>#<N>@<40-hex head>`; the request is `Intake review on <owner>/<repo>#<N> at <head>.`.
 */
import type { LoopCandidatesInput, LoopCandidatesReply } from "@graphloom/sdk";
import { LIST_PULL_STATES, reviewLoopCandidates } from "./kit/reviewloop.js";
import { STAGE_INTAKE_REVIEW } from "./kit/stagelabels.js";

export { LIST_PULL_STATES };

export const loopCandidates = (input: LoopCandidatesInput): LoopCandidatesReply =>
  reviewLoopCandidates(input, { graph: "pr-intake-review", trigger: STAGE_INTAKE_REVIEW, prefix: "design", title: "intake review" });
