// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { createGraph, parseMaintainProfile, parsePullText, prepareTask, pullTests, requestedPull, ProfileError } from "../src/index.js";
import { fixProfile, profileSet } from "./fixture.js";

describe("the profile", () => {
  it("reads the issue-fix profile itself, or from a profile set with pr-maintain's own settings beside it", () => {
    const plain = parseMaintainProfile(fixProfile());
    expect(plain).toMatchObject({ owner: "acme", repo: "widget", maintain: { when: "behind" } });
    expect(plain.fix.runner.entries).toHaveLength(2);
    const set = parseMaintainProfile(profileSet({ when: "conflicting", loop: { author: "dev", headPrefix: "fix/", labels: { none: ["hold"] } } }));
    expect(set.maintain).toEqual({ when: "conflicting", loop: { author: "dev", headPrefix: "fix/", labels: { none: ["hold"] } } });
  });

  it("refuses what it cannot use, naming the field: issue-fix's own problems with their prefix, and its own", () => {
    expect(() => parseMaintainProfile(undefined)).toThrow(ProfileError);
    expect(() => parseMaintainProfile(fixProfile({ project: "widget" }))).toThrow(/project "widget" must be "owner\/name"/);
    expect(() => parseMaintainProfile(fixProfile({ regression: {} }))).toThrow(/pr-maintain profile: issue-fix profile: regression.runner must be one of/);
    expect(() => parseMaintainProfile(profileSet({ when: "always" }))).toThrow(/when must be "behind"/);
    expect(() => parseMaintainProfile(profileSet({ loop: {} }))).toThrow(/loop.author is required/);
    expect(() => parseMaintainProfile(profileSet({ loop: { author: "dev", extra: 1 } }))).toThrow(/loop.extra is not a field/);
    expect(() => parseMaintainProfile({ graphs: { "pr-maintain": {} } })).toThrow(/no issue-fix profile under graphs/);
  });

  it("describes four nodes over the issue-fix profile's environment without its ocr check, Inspect and Push terminal", () => {
    const d = createGraph().describe(fixProfile());
    expect(d.stages.map((s) => s.id)).toEqual(["inspect", "integrate", "check", "push"]);
    expect(d.terminal).toEqual(["inspect", "push"]);
    expect(d.environment?.checks?.map((c) => c.id)).toEqual(["git"]);
    expect(d.requirements.find((r) => r.id === "inspected")?.identityArtifactSchema).toBe("pr-inspect-v1");
  });
});

describe("the request and task new", () => {
  it("names one pull request of the profile's project, with or without the head the task was written for", () => {
    const profile = parseMaintainProfile(fixProfile());
    const sha = "a".repeat(40);
    expect(requestedPull(`Keep acme/widget#7 at ${sha} current.`, profile)).toEqual({ owner: "acme", repo: "widget", number: 7, head: sha });
    expect(requestedPull("Keep https://github.com/acme/widget/pull/9 current", profile)).toEqual({ owner: "acme", repo: "widget", number: 9 });
    expect(requestedPull("Keep other/repo#7 current.", profile)).toMatchObject({ problem: expect.stringContaining("profile's project is acme/widget") });
    expect(requestedPull("Fix acme/widget#7.", profile)).toMatchObject({ problem: expect.stringContaining("must be") });
    expect(parsePullText("acme/widget#7 at nothex")).toBeUndefined();
  });

  it("plans the head's fetch from the clone's remote into its own namespace and a task based on that head", () => {
    const input = { args: ["acme/widget", "7"], repo: { remotes: [{ name: "upstream", url: "git@github.com:acme/widget.git" }], head: "b".repeat(40) }, profile: fixProfile(), options: { dryRun: false } };
    const plan = prepareTask(input);
    expect(plan).toEqual({
      summary: "keep acme/widget#7 current: fetch its head from upstream and start the run there",
      steps: [
        { kind: "fetch", remote: "upstream", refspec: "refs/pull/7/head", intoRef: "refs/graphloom/pr-maintain/acme/widget/7/head" },
        { kind: "resolve", name: "headSha", revParse: "refs/graphloom/pr-maintain/acme/widget/7/head" },
        { kind: "updateRef", from: "${headSha}", to: "refs/graphloom/pr-maintain/acme/widget/7/heads/${headSha}" },
        { kind: "writeTask", path: "pr-maintain/widget-7/task.yaml", fields: { base: "${headSha}", request: "Keep acme/widget#7 at ${headSha} current." } },
      ],
    });
    expect(prepareTask({ ...input, args: ["https://github.com/acme/widget/pull/7"] })).toMatchObject({ steps: expect.any(Array) });
    expect(prepareTask({ ...input, args: ["other/x#7"] })).toMatchObject({ refused: expect.stringContaining("not this profile's project") });
    expect(prepareTask({ ...input, args: ["acme/widget#7", "--base", "x"] })).toMatchObject({ refused: expect.stringContaining("unknown argument") });
    const { profile: _none, ...withoutProfile } = input;
    expect(prepareTask(withoutProfile)).toMatchObject({ refused: expect.stringContaining("needs the issue-fix profile") });
  });
});

describe("the pull request's regression tests", () => {
  it("names the Go tests its test files add and runs each through the runner the profile selects for it, wrapper included", () => {
    const profile = parseMaintainProfile(fixProfile());
    const tests = pullTests(profile.fix, [
      { path: "pkg/x/x_test.go", lines: "+package x\n+func TestUnit(t *testing.T) {\n+}\n+func TestITService(t *testing.T) {}\n+func helper(t *testing.T) {}" },
      { path: "pkg/x/x.go", lines: "+func TestNotATest(t *testing.T) {}" },
    ]);
    expect(tests.map((t) => t.name)).toEqual(["TestUnit", "TestITService"]);
    expect(tests[0]!.ref).toMatchObject({ package: "./pkg/x", name: "TestUnit" });
    const unit = profile.fix.runner.argv(tests[0]!.ref);
    const it = profile.fix.runner.argv(tests[1]!.ref);
    expect(unit).not.toContain("WIDGET_SERVICE=up \"$@\"");
    expect(it.slice(0, 4)).toEqual(["sh", "-c", "WIDGET_SERVICE=up \"$@\"", "it"]);
  });
});
