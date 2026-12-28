// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { executorViews, taskConfigValue, toRunView } from "@graphloom/controller";
import { createInProcessPluginHost } from "@graphloom/plugin-host";
import type { GraphDecision, GraphPlugin, RunView } from "@graphloom/sdk";
import { loadReplayFixture, type ReplayFixture } from "./fixture.js";

/** The plugin a replay calls: an instance, or a built bundle directory (its manifest's `createGraph` entry point). */
export type ReplayPlugin = { plugin: GraphPlugin } | { bundlePath: string };

export interface ReplayResult {
  decision: GraphDecision;
  /** The view the plugin was given, as the controller builds it. */
  view: RunView;
}

/** The view the controller gives the plugin at the fixture's moment: its own `toRunView`, with the executors the run pinned and the config. */
export function replayView(fixture: ReplayFixture): RunView {
  const state = fixture.state;
  const executors = executorViews(state);
  const config = taskConfigValue(state.intake);
  return { ...toRunView(state, { inline: true }), ...(executors !== undefined ? { executors } : {}), ...(config !== undefined ? { config } : {}) };
}

/** A built plugin bundle's graph: reads `entryPoints.createGraph` from its manifest. The bundle must be built (`dist/`). */
export async function loadBundlePlugin(bundlePath: string): Promise<GraphPlugin> {
  const manifest = JSON.parse(readFileSync(path.join(bundlePath, "graphloom.manifest.json"), "utf8")) as { entryPoints?: { createGraph?: string } };
  const entry = manifest.entryPoints?.createGraph;
  if (entry === undefined) throw new Error(`${bundlePath}: the manifest names no createGraph entry point`);
  const file = path.resolve(bundlePath, entry);
  let mod: { createGraph?: () => GraphPlugin };
  try {
    mod = (await import(pathToFileURL(file).href)) as { createGraph?: () => GraphPlugin };
  } catch (err) {
    throw new Error(`${file} cannot be loaded; build the bundle first (npm run build -w <plugin>): ${err instanceof Error ? err.message : String(err)}`);
  }
  if (typeof mod.createGraph !== "function") throw new Error(`${file} exports no createGraph`);
  return mod.createGraph();
}

/**
 * Replays the fixture's moment: gives the plugin the view the controller would, through the in-process plugin host (config
 * attached as the real host does), and returns the plugin's decision. Dispatches nothing and writes nothing.
 */
export async function replayDecision(fixture: ReplayFixture | string, target: ReplayPlugin): Promise<ReplayResult> {
  const loaded = typeof fixture === "string" ? loadReplayFixture(fixture) : fixture;
  const plugin = "plugin" in target ? target.plugin : await loadBundlePlugin(target.bundlePath);
  const config = taskConfigValue(loaded.state.intake);
  const host = createInProcessPluginHost(plugin, { activeVersion: loaded.state.activeVersion, ...(config !== undefined ? { config } : {}) });
  const view = replayView(loaded);
  const advanced = await host.advance({ runId: loaded.state.runId, operationId: "replay", expectedStateRevision: loaded.state.stateRevision }, view);
  await host.close();
  if (!advanced.ok) throw new Error(`the plugin's advance failed on ${loaded.name}: ${JSON.stringify(advanced.observation)}`);
  return { decision: advanced.value, view };
}
