// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import type { DurableRunState } from "@graphloom/controller";

export const FIXTURE_FILE = "fixture.json";
export const FIXTURE_FORMAT = 1;

/** Where a fixture came from: nothing that locates the operator's machine or names a private repository. */
export interface ReplaySource {
  graphId: string;
  /** The plugin version the run had pinned (`issue-fix@0.40.0`) when the state was cut. */
  activeVersion: string;
  /** The evidence ref the state was cut at (inclusive), when it was cut. */
  cutRef?: string;
  /** The recovery episode whose recorded view gave the run's counters at the cut (`ep-...:1`), when one did. */
  episode?: string;
  /** Top-level state fields dropped because no view reads them. */
  dropped: string[];
  /** The keys whose string values the export replaced with placeholders: the privacy test re-applies exactly these. */
  redactedKeys: string[];
  /** The neutral names the export's literal replacements wrote (`example`, `example/store`): the privacy test treats them as already neutral. */
  renamedTo: string[];
}

/**
 * A run state at one moment, neutralized, with what the controller builds a view from: `state` is the durable state of
 * the run cut at the moment of a decision, with its evidence inline. The replay runner gives it to the controller's own
 * `toRunView` and calls the plugin's `advance` on the result.
 */
export interface ReplayFixture {
  format: typeof FIXTURE_FORMAT;
  name: string;
  description: string;
  source: ReplaySource;
  state: DurableRunState;
}

/** A fixture from its directory, or its `fixture.json`. */
export function loadReplayFixture(location: string): ReplayFixture {
  const file = statSync(location).isDirectory() ? path.join(location, FIXTURE_FILE) : location;
  const parsed = JSON.parse(readFileSync(file, "utf8")) as ReplayFixture;
  if (parsed.format !== FIXTURE_FORMAT) throw new Error(`${file}: replay fixture format ${String(parsed.format)}, this runner reads ${FIXTURE_FORMAT}`);
  return parsed;
}

/** Every fixture file under a directory (`<root>/<name>/fixture.json`), sorted. */
export function replayFixtureFiles(root: string): string[] {
  return readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => path.join(root, e.name, FIXTURE_FILE))
    .filter((f) => {
      try {
        return statSync(f).isFile();
      } catch {
        return false;
      }
    })
    .sort();
}
