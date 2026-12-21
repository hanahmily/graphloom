// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { definitionFor } from "../src/graph.js";
import { capSearches, MAX_SEARCHES } from "../src/necessity.js";
import { parseProfile, ProfileError } from "../src/kit/profile.js";
import { prose } from "../src/prose.js";
import { BANYANDB } from "./support.js";

const search = (n: number) => ({ pattern: `p${n}` }) as never;

describe("backticks in the report's prose", () => {
  it("become <code> after escaping; markup stays escaped and a lone backtick stays", () => {
    expect(prose("`ConnManager` now <b>releases</b> it")).toBe("<code>ConnManager</code> now &lt;b&gt;releases&lt;/b&gt; it");
    expect(prose("cut `lone")).toBe("cut `lone");
    expect(prose("`<script>`")).toBe("<code>&lt;script&gt;</code>");
  });
});

describe("N1's search limit is repaired in code", () => {
  it("keeps the first 12 searches, the design's first", () => {
    const n = { design: { searches: [search(1), search(2)] }, searches: Array.from({ length: 14 }, (_, k) => search(k + 3)) };
    const r = capSearches(n);
    expect(r.value.design.searches.length + r.value.searches.length).toBe(MAX_SEARCHES);
    expect(r.value.design.searches).toHaveLength(2);
    expect(r.value.searches[0]).toBe(n.searches[0]);
    expect(r.note).toBe("kept the first 12 of 16 searches");
    expect(capSearches({ design: { searches: [search(1)] }, searches: [] }).note).toBeUndefined();
  });
});

describe("the intake review's toolchains", () => {
  it("come from the profile's toolchains, as data the graph declares", () => {
    expect(definitionFor(parseProfile({ ...BANYANDB, toolchains: { go: "from:go.mod" } }, "pr-intake-review")).toolchains).toEqual({ go: "from:go.mod" });
    expect(definitionFor(parseProfile(BANYANDB, "pr-intake-review")).toolchains).toBeUndefined();
  });

  it("refuse a range or a path", () => {
    expect(() => parseProfile({ ...BANYANDB, toolchains: { go: ">=1.27" } }, "pr-intake-review")).toThrow(ProfileError);
    expect(() => parseProfile({ ...BANYANDB, toolchains: { go: "/usr/local/go" } }, "pr-intake-review")).toThrow(ProfileError);
  });
});
