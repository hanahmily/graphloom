// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { LoopCandidatesInput, LoopCandidatesReply } from "@graphloom/sdk";
import { ProfileError, isLoopable, parseProfile } from "./profile.js";
import { candidateWindows, instantMs } from "./window.js";

/**
 * The windows the loop offers (docs/design-ci-failure-graph.md §2.2): the last `ci.scan.window.maxWindows` full windows whose
 * end plus `settleMinutes` is not after `now`, oldest first, each as the subject `window:<yyyy-mm-ddThhZ>` with the window's start
 * and end as its arguments. The hub admits one submission per subject, so a window that ran is never run again and one that has
 * not run is offered again: that is the watermark, and the plugin keeps no cursor of its own. Nothing older than the lookback is
 * offered. Pure: `now` is the only clock.
 */
export function loopCandidates(input: LoopCandidatesInput): LoopCandidatesReply {
  try {
    if (!isLoopable(input.profile)) return { refused: "the profile has no graphs[\"ci-failure-scan\"].loop section: add \"loop\": {} to loop it" };
    const profile = parseProfile(input.profile);
    const now = instantMs(input.now);
    if (now === undefined) return { refused: "now is not an ISO UTC instant such as 2026-12-28T15:06:07.000Z" };
    const windows = candidateWindows(now, profile.scan.window.maxWindows, profile.scan.window.settleMinutes);
    return { candidates: windows.map((w) => ({ key: w.key, taskArgs: [w.start, w.end] })) };
  } catch (err) {
    if (err instanceof ProfileError) return { refused: err.message.replace(/[\r\n\0]+/g, " ").slice(0, 300) };
    throw err;
  }
}
