// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The hub maintenance executors' rehearsal stand-in (docs/design-graph-rehearsal.md
 * §4.6): a rehearsal never reads the host it runs on, so every id is served
 * from the active scenario's own `reads[id]` and nothing else. No hub socket
 * is opened, no `docker` is run and no file system is read.
 *
 * Each executor keeps the real id, version, effect and input checks, so a
 * graph's inputs are checked in a rehearsal exactly as they are for real, and
 * the grant a real run would need is the only thing a rehearsal does not.
 *
 * A read the scenario has no recording for fails the job, never a fabricated
 * payload, and is logged so the evaluator can report the gap.
 */
import { defineExecutor, nextRead, recordUnverifiedRead, requireScenario, type ExecutorDefinition } from "@graphloom/sdk";
import { executors as realExecutors } from "../executors.js";

const STAND_IN_NAME = "hub-maintenance";

function standIn(real: ExecutorDefinition<unknown, unknown>): ExecutorDefinition<unknown, unknown> {
  const { id, version, effect, inputSchema, inputProblem, inputShape } = real;
  return defineExecutor<unknown, unknown>({
    id,
    effect,
    ...(version !== undefined ? { version } : {}),
    ...(inputSchema !== undefined ? { inputSchema } : {}),
    ...(inputProblem !== undefined ? { inputProblem } : {}),
    ...(inputShape !== undefined ? { inputShape } : {}),
    async execute() {
      // Seam guard (§4.2): refuse before touching anything else.
      const scenario = requireScenario(STAND_IN_NAME);
      const read = nextRead(scenario, id);
      if (read === undefined) {
        recordUnverifiedRead(id);
        return { status: "failed", summary: `rehearsal stand-in: no recorded read for ${id} (the scenario has no reads entry for it)` };
      }
      return { status: "ok", summary: "replayed recorded read (stand-in)", evidence: [{ kind: "other", payload: { hubMaintenance: read } }] };
    },
  });
}

export const executors = (realExecutors as ExecutorDefinition<unknown, unknown>[]).map(standIn);
