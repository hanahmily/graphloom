// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { HOSTED_LABEL, parseYaml, readWorkflow, runnerProblem, YamlError } from "../src/index.js";

describe("the workflow YAML reader", () => {
  it("reads what workflows use: block mappings and sequences, compact mappings in items, quoted and plain scalars over lines, block scalars, flow collections, comments", () => {
    const doc = parseYaml(`# a workflow
---
name: "CI"   # quoted
on:
  pull_request:
    branches: [ main, 'release/*' ]
    paths-ignore:
    - '**.md'
  workflow_dispatch: {}
env:
  A: 'it''s'
  B: "tab\\tand \\u00e9"
jobs:
  build:
    if: github.event_name == 'push' &&
      github.ref == 'refs/heads/main'
    runs-on: ubuntu-24.04
    strategy:
      matrix:
        include:
          - os: linux
            arch: [amd64,
                   arm64]
    steps:
      - name: Checkout
        uses: actions/checkout@v4
        with: { fetch-depth: 0, lfs: true }
      - run: |
          echo "a: b # not a comment"

          make test
      - run: >-
          folded
          text
      -
        name: below the dash
`);
    expect(doc).toEqual({
      name: "CI",
      on: { pull_request: { branches: ["main", "release/*"], "paths-ignore": ["**.md"] }, workflow_dispatch: {} },
      env: { A: "it's", B: "tab\tand é" },
      jobs: {
        build: {
          if: "github.event_name == 'push' && github.ref == 'refs/heads/main'",
          "runs-on": "ubuntu-24.04",
          strategy: { matrix: { include: [{ os: "linux", arch: ["amd64", "arm64"] }] } },
          steps: [
            { name: "Checkout", uses: "actions/checkout@v4", with: { "fetch-depth": "0", lfs: "true" } },
            { run: 'echo "a: b # not a comment"\n\nmake test' },
            { run: "folded\ntext" },
            { name: "below the dash" },
          ],
        },
      },
    });
  });

  it("refuses what it does not read, naming the line: anchors, aliases, merge keys, tags, complex keys, directives, several documents, tabs, duplicate keys", () => {
    const refused: Array<[string, RegExp]> = [
      ["a: &x 1\nb: *x\n", /line 1: anchors and aliases/],
      ["base:\n  k: v\njob:\n  <<: {k: v}\n", /line 4: merge keys/],
      ["a: !!str 1\n", /tags are not read/],
      ["? a\n: b\n", /complex keys/],
      ["%YAML 1.2\n---\na: 1\n", /directives/],
      ["a: 1\n---\nb: 2\n", /several YAML documents/],
      ["a:\n\tb: 1\n", /line 2: a tab in indentation/],
      ["a: 1\na: 2\n", /line 2: duplicate key "a"/],
      ["a: [1, 2\n", /unterminated flow collection/],
      ["a: \"open\n", /unterminated quoted scalar/],
      ["a:\n  b: 1\n   c: 2\n", /a plain scalar holding/],
      ["a: b: c\n", /a plain scalar holding/],
      ["a:\n  b:\n    c: 1\n   d: 2\n", /line 4: unexpected indentation/],
    ];
    for (const [text, why] of refused) {
      expect(() => parseYaml(text), text).toThrow(YamlError);
      expect(() => parseYaml(text), text).toThrow(why);
    }
  });

  it("keeps every scalar a string: `on` is a key, never true", () => {
    expect(parseYaml("on: push\nyes: no\nn: 1\nempty:\n")).toEqual({ on: "push", yes: "no", n: "1", empty: null });
  });
});

describe("the GitHub-hosted runner check", () => {
  it("accepts literal GitHub-hosted labels only", () => {
    for (const label of ["ubuntu-latest", "ubuntu-24.04", "ubuntu-22.04-arm", "windows-latest", "windows-2025", "windows-11-arm", "macos-latest", "macos-15", "macos-14-xlarge", "macos-15-intel", "Ubuntu-Latest"]) expect(HOSTED_LABEL.test(label), label).toBe(true);
    for (const label of ["self-hosted", "linux", "ubuntu", "ubuntu-latest-8core", "ubuntu-24.04-16core", "macos", "windows-latest-arm64", "arc-runner"]) expect(HOSTED_LABEL.test(label), label).toBe(false);
    expect(runnerProblem(["ubuntu-latest"])).toBeUndefined();
    expect(runnerProblem({ labels: "ubuntu-latest" })).toBeUndefined();
    expect(runnerProblem({ group: "g", labels: ["ubuntu-latest"] })).toMatch(/runner group/);
    expect(runnerProblem("${{ matrix.runner }}")).toMatch(/expression/);
    expect(runnerProblem(["ubuntu-latest", "self-hosted"])).toMatch(/self-hosted/);
  });

  it("collects a workflow's local reusable calls, run scripts and local actions", () => {
    const r = readWorkflow(".github/workflows/ci.yml", "jobs:\n  a:\n    uses: ./.github/workflows/test.yml\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: ./.github/actions/setup/\n      - run: make lint\n");
    expect(r).toEqual({ ok: true, calls: [".github/workflows/test.yml"], scripts: ["make lint"], localActions: [".github/actions/setup"] });
  });
});
