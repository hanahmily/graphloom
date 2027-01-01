// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const plugin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "examples", "plugins", "pr-review");
const json = (file: string): Record<string, unknown> => JSON.parse(readFileSync(path.join(plugin, file), "utf8")) as Record<string, unknown>;

describe("the shipped pr-review loop", () => {
  it("is the documented definition, over the shipped profile, and the plugin publishes loops/", () => {
    const definition = json("loops/banyandb-pr-review.json");
    expect(definition).toMatchObject({ name: "banyandb-pr-review", graph: "pr-review", profile: "banyandb", sink: "hub", limits: { maxStartsPerTick: 1, maxLiveRuns: 1, maxLivePerGroup: 1 }, hold: "subject", task: { request: "Review on {args}." } });
    // No daily cap: a maintainer's label triggers each review (docs/design-loop.md section 8).
    expect((definition.limits as Record<string, unknown>).maxStartsPerDay).toBeUndefined();
    expect((json("package.json") as { files: string[] }).files).toContain("loops");
  });

  it("declares the hook's reads in the manifest, and the shipped profile names the maintainer and consumes its trigger label, with no chained transition", () => {
    expect(json("graphloom.manifest.json").loop).toEqual({ protocol: 1, reads: ["graphloom.github/list-pull-states", "graphloom.github/list-pull-activity"] });
    expect(json("profiles/banyandb.json")).toMatchObject({ loop: { author: "hanahmily", documents: ["docs/design/**"] }, stageLabels: { consume: true } });
  });
});
