// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * A second review of a commit this graph already reviewed, started because the author replied (design §9.3): only the findings that
 * review left open are judged again, each by its aspect's verifier with the replies. No reviewer sweeps the change, so no new finding
 * can be raised: another pass over the same code finds other things, and that is no news for the author.
 *
 * Every other case is a full review, as it always was: a new head, another base, a commit whose review left nothing open, a label set
 * again with no reply, and a review none of whose open findings a verifier can judge here. It is decided from the evidence, so the
 * graph, the draft and the validators agree.
 */
import type { EvidenceRecord } from "@graphloom/sdk";
import type { Analysis } from "./kit/analysis.js";
import { ASPECTS } from "./kit/aspects.js";
import { pinnedBase } from "./kit/commands.js";
import { isObject } from "./kit/evidence.js";
import { authorReplies, repliedItems } from "./kit/replies.js";
import type { PullRequest } from "./kit/request.js";
import { openFindings, registryFromEvidence } from "./prior.js";
import { aspectPrior, type AspectPrior } from "./priorreview.js";
import { priorRead } from "./runcontext.js";

/** What such a review says of itself, in the posted review and in its report. */
export const RECHECK_LINE = "This commit was reviewed before and its author has replied since, so only the findings that review left open were looked at again.";

/** Whether this review only judges the open findings again; `files` is the review's recorded scope. */
export function isRecheck(evidence: readonly EvidenceRecord[], pr: Pick<PullRequest, "head">, analysis: Pick<Analysis, "snapshot">, files: readonly string[]): boolean {
  const read = priorRead(evidence);
  if (read === undefined || read.prior.state !== "read" || read.prior.layout !== "v2") return false;
  const review = isObject(read.prior.value.review) ? read.prior.value.review : {};
  const head = Array.isArray(review.heads) ? review.heads.filter(isObject).at(-1) : undefined;
  const base = pinnedBase(evidence);
  // The latest review the section records is of this very commit over this very base.
  if (base === undefined || head?.sha !== pr.head || head.base !== base) return false;
  const registry = registryFromEvidence(evidence);
  const open = openFindings(registry);
  // A posted review of this commit left each of them open (a run that stopped before it posted records nothing of them).
  if (open.length === 0 || open.some((i) => i.history.at(-1)?.head !== pr.head)) return false;
  if (repliedItems(authorReplies(open, analysis.snapshot)).size === 0) return false;
  const scope = new Set(files);
  return ASPECTS.some((a) => openOnly(aspectPrior(registry, a, analysis.snapshot.files, scope, pr.head)).given.length > 0);
}

/** What an aspect is given of the earlier findings in such a review: the open ones. A drafted one was never raised, so it stays as it is. */
export const openOnly = (p: AspectPrior): AspectPrior => ({ ...p, given: p.given.filter((g) => g.drafted === undefined) });
