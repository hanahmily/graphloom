// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * A graph's private state and the jobs it counts (docs/design-typescript-core.md, "Writing plugins: counting
 * per-run limits"). A counter in private state (corrections spent, attempts made) changes only in the decision that
 * dispatches the job it counts. A preparatory step before that job (writing files the job reads, observing, restoring a
 * file) dispatches nothing the counter counts, so it must carry the state the call started with: the next call reaches
 * the same branch from the committed state and changes the counter once, with the job. A preparatory step that commits
 * the counter too makes that next call count again.
 */
import type { GraphDecision, RunView } from "./types.js";

/**
 * `decision` with the private state the call started with: the state the run holds in `view`, unchanged. A run that
 * holds none leaves the decision without one, which the controller reads as "no change".
 */
export function keepStartingPrivateState(view: Pick<RunView, "privateState">, decision: GraphDecision): GraphDecision {
  const { privateState: _dropped, ...rest } = decision;
  return view.privateState === undefined ? rest : { ...rest, privateState: view.privateState };
}
