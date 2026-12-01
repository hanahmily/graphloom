// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * A run's toolchain pins (docs/design-toolchains.md). The composition root
 * resolves the task's toolchains against the operator's config; the controller
 * only records what it was given, checks it agrees with the task, and on resume
 * compares it with the pin: a difference stops the run unless the operator asked
 * for it, and then it is recorded as a transition.
 */
import type { GraphDefinition } from "@graphloom/sdk";
import { IntakeError } from "./intake-error.js";
import type { TaskFile } from "./intake.js";
import type { DurableRunState, ToolchainPin, ToolchainTransitionRecord } from "./state.js";

/** A resume's toolchains: what the composition root resolved now, and whether the operator moved the pin. */
export interface ToolchainRequest {
  pins: ToolchainPin[];
  /**
   * The toolchains the operator moved (`resume --toolchain <name>=<version>`), by name: only these may differ
   * from the pin, and the change is recorded as a transition. Any other difference still stops the run.
   */
  moved?: string[];
  /** Pinned toolchains that no longer resolve, each with why; the resume stops on them. */
  problems?: string[];
}

/** The pins in name order, each checked for shape; a name twice is refused. */
export function normalizeToolchains(pins: readonly ToolchainPin[]): ToolchainPin[] {
  const seen = new Set<string>();
  for (const pin of pins) {
    if (typeof pin.name !== "string" || typeof pin.version !== "string" || typeof pin.dir !== "string" || pin.dir === "") {
      throw new IntakeError("a toolchain pin needs a name, a version and a directory");
    }
    if (seen.has(pin.name)) throw new IntakeError(`toolchain ${pin.name} is pinned twice`);
    seen.add(pin.name);
  }
  return pins.map((p) => ({ name: p.name, version: p.version, dir: p.dir })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * The toolchains a run declares: the graph's `toolchains` (what its `describe(config)` returned, e.g. a profile's
 * versions) with the task file's own block over them, name by name: the task's version wins for a name both declare.
 * Undefined when neither declares any.
 */
export function declaredToolchains(task: Pick<TaskFile, "toolchains">, definition?: Pick<GraphDefinition, "toolchains">): Record<string, string> | undefined {
  const merged: Record<string, string> = { ...(definition?.toolchains ?? {}), ...(task.toolchains ?? {}) };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/**
 * At intake: the pins must be exactly the run's declared toolchains (`declaredToolchains`: the graph's, with the
 * task's over them), each at its declared version.
 */
export function intakeToolchains(task: Pick<TaskFile, "toolchains">, pins: readonly ToolchainPin[] | undefined, definition?: Pick<GraphDefinition, "toolchains">): ToolchainPin[] | undefined {
  const declared = declaredToolchains(task, definition) ?? {};
  const given = normalizeToolchains(pins ?? []);
  const names = Object.keys(declared).sort();
  const wrong = given.length !== names.length || given.some((p, i) => p.name !== names[i] || declared[p.name] !== p.version);
  if (wrong) {
    throw new IntakeError(`the run declares toolchains ${describe(names.map((name) => ({ name, version: declared[name]! })))}, but was given ${describe(given)}`);
  }
  return given.length > 0 ? given : undefined;
}

function describe(pins: ReadonlyArray<{ name: string; version: string }>): string {
  return pins.length === 0 ? "none" : pins.map((p) => `${p.name} ${p.version}`).join(", ");
}

/** How the resolved pins differ from the run's, one phrase per toolchain; empty when they agree. */
export function toolchainDifferences(pinned: readonly ToolchainPin[], current: readonly ToolchainPin[]): string[] {
  const before = new Map(pinned.map((p) => [p.name, p]));
  const after = new Map(current.map((p) => [p.name, p]));
  const out: string[] = [];
  for (const name of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const a = before.get(name);
    const b = after.get(name);
    if (a === undefined) out.push(`${name} ${b!.version} (${b!.dir}) is not pinned`);
    else if (b === undefined) out.push(`${name} ${a.version} (${a.dir}) is pinned but was not resolved`);
    else if (a.version !== b.version || a.dir !== b.dir) out.push(`${name} is pinned to ${a.version} at ${a.dir}, but resolves to ${b.version} at ${b.dir}`);
  }
  return out;
}

/**
 * On resume: the run's toolchains after this resume and the transition to
 * record (an operator move that changed something), or why the resume stops
 * (a difference nobody asked for). No request: the pins stay as they are.
 */
export function resumeToolchains(
  state: Pick<DurableRunState, "toolchains" | "generation">,
  request: ToolchainRequest | undefined,
): { blocker: string } | { pins?: ToolchainPin[]; transition?: ToolchainTransitionRecord } {
  const unchanged = state.toolchains !== undefined ? { pins: state.toolchains } : {};
  if (request === undefined) return unchanged;
  const pinned = state.toolchains ?? [];
  const hint = pinned.map((p) => `--toolchain ${p.name}=${p.version}`).join(" ") || "--toolchain <name>=<version>";
  if (request.problems !== undefined && request.problems.length > 0) {
    return { blocker: `${request.problems.join("; ")}; restore it in the toolchains config, or resume with --toolchain <name>=<version> to move it` };
  }
  const current = normalizeToolchains(request.pins);
  const moved = new Set(request.moved ?? []);
  const unasked = toolchainDifferences(pinned.filter((p) => !moved.has(p.name)), current.filter((p) => !moved.has(p.name)));
  if (unasked.length > 0) {
    return { blocker: `${unasked.join("; ")}; restore the toolchains config, or resume with ${hint} to re-pin it` };
  }
  if (toolchainDifferences(pinned, current).length === 0) return unchanged;
  return {
    ...(current.length > 0 ? { pins: current } : {}),
    transition: { from: [...pinned], to: current, generation: state.generation, at: new Date().toISOString() },
  };
}
