// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * What the intake review's diagram job is asked to draw (design §6.10, decided in plugin code from the report, never by a
 * model). A job costs a session, so it runs only for a picture that is worth it: a new feature's data path, or a lifecycle that
 * is a state machine. A fix draws no data flow, whatever the report lists, and a lifecycle with fewer than two transitions (a
 * flag set once, a counter) is a line of text, not a machine. When nothing is worth drawing no job is dispatched, and the page
 * shows the plugin's own small drawing of a feature beside its text.
 */
import type { DiagramInput } from "./kit/diagrams.js";
import type { PrKind } from "./kit/prkind.js";

/** The fewest transitions a lifecycle entry needs to be drawn as a state machine. */
export const MIN_MACHINE_TRANSITIONS = 2;

/** `input` reduced to what is worth a diagram for a change of this kind. */
export function diagramInputFor(input: DiagramInput, kind: PrKind): DiagramInput {
  return {
    features: kind === "fix" ? [] : input.features.filter((f) => f.stages.length >= 2 && f.flows.length >= 1),
    states: input.states.filter((s) => s.entry.transitions.length >= MIN_MACHINE_TRANSITIONS),
  };
}
