// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Which pull requests the PR-review loop starts (docs/design-pr-triage-loop.md §2): the open, non-draft ones the maintainer
 * labelled `gl:code-review`, selected by the review kit's shared hook (kit/reviewloop.ts). Subject
 * `review:<owner>/<repo>#<N>@<40-hex head>`; the request is `Review on <owner>/<repo>#<N> at <head>.`.
 */
import type { LoopCandidatesInput, LoopCandidatesReply } from "@graphloom/sdk";
import { LIST_PULL_STATES, reviewLoopCandidates } from "./kit/reviewloop.js";
import { STAGE_CODE_REVIEW } from "./kit/stagelabels.js";

export { LIST_PULL_STATES };

export const loopCandidates = (input: LoopCandidatesInput): LoopCandidatesReply =>
  reviewLoopCandidates(input, { graph: "pr-review", trigger: STAGE_CODE_REVIEW, prefix: "review", title: "PR review" });
