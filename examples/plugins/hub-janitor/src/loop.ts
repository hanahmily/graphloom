// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { LoopCandidatesInput, LoopCandidatesReply } from "@graphloom/sdk";
import { instantMs } from "./observations.js";
import { ProfileError, parseProfile } from "./profile.js";

/**
 * One candidate a day: the subject is `day:<yyyy-mm-dd>` of `now` (UTC), with no task arguments. The key is
 * time-based, so a failed or blocked day stays reserved and the next day gets a fresh one. Pure: `now` is the only clock.
 */
export function loopCandidates(input: LoopCandidatesInput): LoopCandidatesReply {
  const profile = input.profile;
  if (profile === null || typeof profile !== "object" || Array.isArray(profile) || !("loop" in profile)) {
    return { refused: "the profile has no loop section: add \"loop\": {} to loop it" };
  }
  try {
    parseProfile(profile);
  } catch (err) {
    if (err instanceof ProfileError) return { refused: err.message.replace(/[\r\n\0]+/g, " ").slice(0, 300) };
    throw err;
  }
  if (instantMs(input.now) === undefined) return { refused: "now is not an ISO UTC instant such as 2026-11-30T03:00:00.000Z" };
  return { candidates: [{ key: `day:${input.now.slice(0, 10)}`, taskArgs: [] }] };
}
