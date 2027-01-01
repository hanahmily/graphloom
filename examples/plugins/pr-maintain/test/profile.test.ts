// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { createGraph, kindLabels, parseMaintainProfile, parsePullText, prepareTask, pullTests, requestedPull, ProfileError } from "../src/index.js";
import { fixProfile, profileSet } from "./fixture.js";

describe("the profile", () => {
  it("reads the issue-fix profile itself, or from a profile set with pr-maintain's own settings beside it", () => {
    const plain = parseMaintainProfile(fixProfile());
    expect(plain).toMatchObject({ owner: "acme", repo: "widget", maintain: { when: "behind" } });
    expect(plain.fix.runner.entries).toHaveLength(2);
    const set = parseMaintainProfile(profileSet({ when: "conflicting", loop: { author: "dev", headPrefix: "fix/", labels: { none: ["hold"] } } }));
    expect(set.maintain).toEqual({ when: "conflicting", holds: "stop", loop: { author: "dev", headPrefix: "fix/", labels: { none: ["hold"] } } });
  });

  it("takes only the harness of a role whose model and effort the issue-fix profile sets", () => {
    const harnesses = { implementer: { harness: "claude-code", model: "claude-sonnet-5-6", effort: "high" } };
    expect(createGraph().describe(fixProfile({ harnesses }))).toEqual(createGraph().describe(fixProfile()));
    expect(parseMaintainProfile(fixProfile({ harnesses })).fix.roles.implementer).toBe("claude-code");
  });

  it("reads the contributor loop's settings: holds, routing, areas, documents, milestone.default and update.method", () => {
    const set = parseMaintainProfile(profileSet({
      holds: "label",
      loop: { author: "maintainer" },
      routing: { feature: ["enhancement"], fix: ["bug", "documentation"] },
      areas: { "server/**": "area/server", "*.md": "area/docs" },
      documents: ["docs/design/**"],
      milestone: { default: "0.9.0" },
      update: { method: "rebase" },
    }));
    expect(set.maintain).toEqual({
      when: "behind",
      holds: "label",
      loop: { author: "maintainer" },
      routing: { feature: ["enhancement"], fix: ["bug", "documentation"] },
      areas: [{ glob: "server/**", label: "area/server" }, { glob: "*.md", label: "area/docs" }],
      documents: ["docs/design/**"],
      milestone: { default: "0.9.0" },
      update: { method: "rebase", scope: "approved" },
    });
    expect(kindLabels(set.maintain)).toEqual(["enhancement", "bug", "documentation"]);
  });

  it("reads ci: approving is off unless autoApprove is true, and only the listed workflow files are trusted", () => {
    expect(parseMaintainProfile(profileSet({ holds: "label", loop: { author: "m" } })).maintain.ci).toBeUndefined();
    expect(parseMaintainProfile(profileSet({ ci: { trustedWorkflows: [".github/workflows/ci.yml"] } })).maintain.ci).toEqual({ autoApprove: false, trustedWorkflows: [".github/workflows/ci.yml"] });
    expect(parseMaintainProfile(profileSet({ ci: { autoApprove: true, trustedWorkflows: [".github/workflows/ci.yml", ".github/workflows/lint.yaml", ".github/workflows/ci.yml"] } })).maintain.ci).toEqual({ autoApprove: true, trustedWorkflows: [".github/workflows/ci.yml", ".github/workflows/lint.yaml"] });
  });

  it("reads ci.triage (§18): off unless enabled; a bad value is refused, naming the field", () => {
    const base = { holds: "label", loop: { author: "m" }, routing: { fix: ["bug"] }, route: { enabled: true } };
    expect(parseMaintainProfile(profileSet({ ...base })).maintain.ci).toBeUndefined();
    expect(parseMaintainProfile(profileSet({ ...base, ci: { trustedWorkflows: [".github/workflows/ci.yml"] } })).maintain.ci).not.toHaveProperty("triage");
    expect(parseMaintainProfile(profileSet({ ...base, ci: { triage: { enabled: true } } })).maintain.ci?.triage).toEqual({ enabled: true, dryRun: false, maxRerunsPerDay: 5 });
    expect(parseMaintainProfile(profileSet({ ...base, ci: { triage: { enabled: true, dryRun: true, maxRerunsPerDay: 2 } } })).maintain.ci?.triage).toEqual({ enabled: true, dryRun: true, maxRerunsPerDay: 2 });
    expect(parseMaintainProfile(profileSet({ ...base, ci: { triage: {} } })).maintain.ci?.triage).toEqual({ enabled: false, dryRun: false, maxRerunsPerDay: 5 });
    expect(() => parseMaintainProfile(profileSet({ ...base, ci: { triage: { enabled: "yes" } } }))).toThrow(/ci.triage.enabled must be true or false/);
    expect(() => parseMaintainProfile(profileSet({ ...base, ci: { triage: { dryRun: 1 } } }))).toThrow(/ci.triage.dryRun must be true or false/);
    for (const bad of [0, -1, 51, 2.5, "5"]) expect(() => parseMaintainProfile(profileSet({ ...base, ci: { triage: { maxRerunsPerDay: bad } } })), String(bad)).toThrow(/ci.triage.maxRerunsPerDay must be a whole number from 1 to 50/);
    for (const scope of ["all", "approved"]) expect(parseMaintainProfile(profileSet({ ...base, ci: { triage: { enabled: true, scope } } })).maintain.ci?.triage).toEqual({ enabled: true, dryRun: false, maxRerunsPerDay: 5, scope });
    expect(() => parseMaintainProfile(profileSet({ ...base, ci: { triage: { scope: "mine" } } }))).toThrow(/ci.triage.scope must be "all" .* or "approved"/);
    expect(() => parseMaintainProfile(profileSet({ ...base, ci: { triage: { auto: true } } }))).toThrow(/ci.triage.auto is not a field/);
    expect(() => parseMaintainProfile(profileSet({ ...base, ci: { triage: [] } }))).toThrow(/ci.triage must be/);
    // It needs the contributor loop and Route, where the red path it stands before is.
    expect(() => parseMaintainProfile(profileSet({ loop: { author: "m" }, ci: { triage: { enabled: true } } }))).toThrow(/ci.triage needs holds "label"/);
    expect(() => parseMaintainProfile(profileSet({ holds: "label", loop: { author: "m" }, ci: { triage: { enabled: true } } }))).toThrow(/ci.triage needs graphs\["pr-maintain"\].route enabled/);
    expect(() => parseMaintainProfile(profileSet({ ...base, route: { enabled: false }, ci: { triage: { enabled: true } } }))).toThrow(/route enabled/);
  });

  it("refuses the contributor loop's settings it cannot use, naming the field", () => {
    expect(() => parseMaintainProfile(profileSet({ holds: "comment" }))).toThrow(/holds must be "stop".*or "label"/);
    expect(() => parseMaintainProfile(profileSet({ holds: "label" }))).toThrow(/holds "label" needs loop.author/);
    expect(() => parseMaintainProfile(profileSet({ loop: { author: "dev", includeAuthor: true } }))).toThrow(/includeAuthor needs holds "label"/);
    expect(() => parseMaintainProfile(profileSet({ holds: "label", loop: { author: "dev", includeAuthor: "yes" } }))).toThrow(/includeAuthor must be true or false/);
    expect(parseMaintainProfile(profileSet({ holds: "label", loop: { author: "dev", includeAuthor: true } })).maintain.loop?.includeAuthor).toBe(true);
    expect(() => parseMaintainProfile(profileSet({ holds: "label", loop: { author: "m" }, classify: { harness: "claude-code" } }))).toThrow(/classify needs graphs\["pr-maintain"\]\.routing/);
    expect(() => parseMaintainProfile(profileSet({ holds: "label", loop: { author: "m" }, routing: { fix: ["bug"] }, classify: { harness: "gpt" } }))).toThrow(/classify.harness must be one of/);
    expect(parseMaintainProfile(profileSet({ holds: "label", loop: { author: "m" }, routing: { fix: ["bug"] }, classify: { harness: "claude-code", model: "haiku" } })).maintain.classify).toEqual({ harness: "claude-code", model: "haiku", maxPatchBytes: 24_000 });
    expect(() => parseMaintainProfile(profileSet({ holds: "label", loop: { author: "m" }, merge: { enabled: "yes" } }))).toThrow(/merge.enabled must be true or false/);
    expect(() => parseMaintainProfile(profileSet({ holds: "label", loop: { author: "m" }, merge: { summarizer: { harness: "gpt" } } }))).toThrow(/merge.summarizer.harness must be one of/);
    expect(() => parseMaintainProfile(profileSet({ holds: "label", loop: { author: "m" }, merge: { auto: true } }))).toThrow(/merge.auto is not a field/);
    expect(parseMaintainProfile(profileSet({ holds: "label", loop: { author: "m" }, merge: { enabled: true, blockLabels: ["do-not-merge"], summarizer: { harness: "claude-code", model: "haiku" } } })).maintain.merge).toEqual({ enabled: true, dryRun: false, blockLabels: ["do-not-merge"], summarizer: { harness: "claude-code", model: "haiku" } });
    expect(parseMaintainProfile(profileSet({ holds: "label", loop: { author: "m" }, merge: { enabled: true, selfApproval: "committer" } })).maintain.merge).toMatchObject({ selfApproval: "committer" });
    expect(parseMaintainProfile(profileSet({ holds: "label", loop: { author: "m" }, merge: { enabled: true } })).maintain.merge).not.toHaveProperty("selfApproval");
    expect(() => parseMaintainProfile(profileSet({ holds: "label", loop: { author: "m" }, merge: { selfApproval: "anyone" } }))).toThrow(/merge.selfApproval must be "committer"/);
    // merge.reapproveAfterUpdate (§14.6): off unless true; a bad value is refused.
    expect(parseMaintainProfile(profileSet({ holds: "label", loop: { author: "m" }, merge: { enabled: true, reapproveAfterUpdate: true } })).maintain.merge).toMatchObject({ reapproveAfterUpdate: true });
    expect(parseMaintainProfile(profileSet({ holds: "label", loop: { author: "m" }, merge: { enabled: true } })).maintain.merge).not.toHaveProperty("reapproveAfterUpdate");
    expect(parseMaintainProfile(profileSet({ holds: "label", loop: { author: "m" }, merge: { reapproveAfterUpdate: false } })).maintain.merge).not.toHaveProperty("reapproveAfterUpdate");
    expect(() => parseMaintainProfile(profileSet({ holds: "label", loop: { author: "m" }, merge: { reapproveAfterUpdate: "yes" } }))).toThrow(/merge.reapproveAfterUpdate must be true or false/);
    // ci.freshRun and merge.reapproveBaseMerge (§22.2): off unless true, neither turning on the other or reapproveAfterUpdate.
    const both = parseMaintainProfile(profileSet({ holds: "label", loop: { author: "m" }, ci: { autoApprove: true, freshRun: true }, merge: { enabled: true, reapproveBaseMerge: true } })).maintain;
    expect(both.ci).toMatchObject({ freshRun: true });
    expect(both.merge).toMatchObject({ reapproveBaseMerge: true });
    expect(both.merge).not.toHaveProperty("reapproveAfterUpdate");
    for (const value of [undefined, false]) {
      const off = parseMaintainProfile(profileSet({ holds: "label", loop: { author: "m" }, ci: { autoApprove: true, freshRun: value }, merge: { enabled: true, reapproveAfterUpdate: true, reapproveBaseMerge: value } })).maintain;
      expect(off.ci).not.toHaveProperty("freshRun");
      expect(off.merge).not.toHaveProperty("reapproveBaseMerge");
    }
    expect(() => parseMaintainProfile(profileSet({ holds: "label", loop: { author: "m" }, ci: { freshRun: "yes" } }))).toThrow(/ci.freshRun must be true or false/);
    expect(() => parseMaintainProfile(profileSet({ holds: "label", loop: { author: "m" }, merge: { reapproveBaseMerge: 1 } }))).toThrow(/merge.reapproveBaseMerge must be true or false/);
    expect(parseMaintainProfile(profileSet({ holds: "label", loop: { author: "m" } })).maintain.merge).toBeUndefined();
    const routed = (route: Record<string, unknown>) => profileSet({ holds: "label", loop: { author: "m" }, routing: { feature: ["enhancement"], fix: ["bug"] }, route });
    expect(parseMaintainProfile(routed({ enabled: true })).maintain.route).toEqual({ enabled: true, dryRun: false });
    expect(parseMaintainProfile(routed({ enabled: true, dryRun: true })).maintain.route).toEqual({ enabled: true, dryRun: true });
    expect(parseMaintainProfile(routed({})).maintain.route).toEqual({ enabled: false, dryRun: false });
    expect(() => parseMaintainProfile(routed({ enabled: "yes" }))).toThrow(/route.enabled must be true or false/);
    expect(() => parseMaintainProfile(routed({ enabled: true, checks: {} }))).toThrow(/route.checks is not a field/);
    expect(() => parseMaintainProfile(profileSet({ holds: "label", loop: { author: "m" }, route: { enabled: true } }))).toThrow(/needs .*routing/);
    expect(parseMaintainProfile(profileSet({ holds: "label", loop: { author: "m" } })).maintain.route).toBeUndefined();
    expect(() => parseMaintainProfile(profileSet({ routing: { kind: ["bug"] } }))).toThrow(/routing.kind is not a field; the fields are feature, fix/);
    expect(() => parseMaintainProfile(profileSet({ routing: { fix: [] } }))).toThrow(/routing.fix must list 1 to 20 label names/);
    expect(() => parseMaintainProfile(profileSet({ areas: { "../x/**": "area/x" } }))).toThrow(/areas glob "..\/x\/\*\*" must be repository-relative/);
    expect(() => parseMaintainProfile(profileSet({ areas: { "x/**": "" } }))).toThrow(/areas\["x\/\*\*"\] must be a label name/);
    expect(() => parseMaintainProfile(profileSet({ documents: "docs/**" }))).toThrow(/documents must list 1 to 32 path globs/);
    expect(() => parseMaintainProfile(profileSet({ documents: ["/docs/**"] }))).toThrow(/documents glob "\/docs\/\*\*" must be repository-relative/);
    expect(() => parseMaintainProfile(profileSet({ milestone: { next: "x" } }))).toThrow(/milestone.next is not a field/);
    expect(() => parseMaintainProfile(profileSet({ milestone: { default: " " } }))).toThrow(/milestone.default must be an open milestone's title/);
    expect(() => parseMaintainProfile(profileSet({ update: { method: "squash" } }))).toThrow(/update.method must be "merge"/);
    expect(() => parseMaintainProfile(profileSet({ update: { scope: "some" } }))).toThrow(/update.scope must be "approved"/);
    expect(parseMaintainProfile(profileSet({ update: { scope: "all" } })).maintain.update).toEqual({ method: "merge", scope: "all" });
    expect(parseMaintainProfile(profileSet({ update: { skipWhileLabels: ["gl:x"] } })).maintain.update).toEqual({ method: "merge", scope: "approved", skipWhileLabels: ["gl:x"] });
    expect(() => parseMaintainProfile(profileSet({ update: { skipWhileLabels: "gl:x" } }))).toThrow(/skipWhileLabels/);
    expect(() => parseMaintainProfile(profileSet({ update: { skipWhileLabels: [""] } }))).toThrow(/skipWhileLabels/);
    expect(() => parseMaintainProfile(profileSet({ ci: { autoApprove: "yes" } }))).toThrow(/ci.autoApprove must be true or false/);
    expect(() => parseMaintainProfile(profileSet({ ci: { trustedWorkflows: ["ci.yml"] } }))).toThrow(/ci.trustedWorkflows must list at most 64 workflow files as .github\/workflows/);
    expect(parseMaintainProfile(profileSet({ ci: { autoApprove: true, trustedWorkflows: [".github/workflows/ci.yml"], protectedPaths: ["go.mod", "go.mod", ".github"] } })).maintain.ci).toEqual({ autoApprove: true, trustedWorkflows: [".github/workflows/ci.yml"], protectedPaths: ["go.mod", ".github"] });
    for (const bad of [["/go.mod"], ["!go.mod"], [""], "go.mod", [3]]) expect(() => parseMaintainProfile(profileSet({ ci: { protectedPaths: bad } }))).toThrow(/ci.protectedPaths must list at most 256 repository paths/);
    expect(() => parseMaintainProfile(profileSet({ ci: { approve: true } }))).toThrow(/ci.approve is not a field; the fields are autoApprove, trustedWorkflows, protectedPaths/);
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

  it("describes the whole cut of 0.2.0 (the same for both loops) over the issue-fix profile's environment without its ocr check", () => {
    const d = createGraph().describe(fixProfile());
    expect(d.stages.map((s) => s.id)).toEqual(["inspect", "describe", "integrate", "check", "push", "update", "approve", "merge", "route", "rereview", "reapprove", "triage", "hold"]);
    expect(d.terminal).toEqual(["inspect", "describe", "push", "update", "approve", "merge", "route", "rereview", "reapprove", "triage", "hold"]);
    expect(d.edges).toHaveLength(26);
    expect(d.edges).toContainEqual({ from: "describe", to: "triage" });
    expect(d.edges).toContainEqual({ from: "approve", to: "triage" });
    expect(d.edges).toContainEqual({ from: "triage", to: "route" });
    // 0.18.0: a re-approval check goes from Describe to Re-approval, the changelog merge's push goes on to it, and it hands over to Approve (§14.6).
    expect(d.edges).toContainEqual({ from: "describe", to: "reapprove" });
    expect(d.edges).toContainEqual({ from: "push", to: "reapprove" });
    expect(d.edges).toContainEqual({ from: "reapprove", to: "approve" });
    // 0.15.0: a re-review check goes from Describe to Re-review (§16).
    expect(d.edges).toContainEqual({ from: "describe", to: "rereview" });
    // 0.10.0: an update that made a new head goes on to Approve in the same run (docs/design-pr-maintain.md §13.2); every other edge stays.
    expect(d.edges).toContainEqual({ from: "update", to: "approve" });
    expect(d.edges).toContainEqual({ from: "update", to: "hold" });
    // 0.12.0: a branch update GitHub reports conflicting may go on to Integrate (a changelog-only conflict), and a pushed head to Approve.
    expect(d.edges).toContainEqual({ from: "update", to: "integrate" });
    expect(d.edges).toContainEqual({ from: "push", to: "approve" });
    const contributor = createGraph().describe(profileSet({ holds: "label", loop: { author: "maintainer" } }));
    expect({ stages: contributor.stages, edges: contributor.edges, terminal: contributor.terminal, start: contributor.start }).toEqual({ stages: d.stages, edges: d.edges, terminal: d.terminal, start: d.start });
    expect(d.environment?.checks?.map((c) => c.id)).toEqual(["git"]);
    expect(d.requirements.find((r) => r.id === "inspected")?.identityArtifactSchema).toBe("pr-inspect-v1");
  });

  it("declares the profile's environment and toolchains in the author loop only: the contributor loop runs no repository code", () => {
    const fix = fixProfile({
      environment: {
        checks: [{ id: "ocr", argv: ["sh", "-c", "echo /bin/true"] }, { id: "go", argv: ["go", "version"] }],
        prepare: [{ id: "generate", argv: ["make", "generate"] }],
        teardown: [{ id: "cluster", argv: ["sh", "-c", "true"] }],
        pinnedFiles: [{ path: "CONTRIBUTING.md", sha256: "0".repeat(64) }],
      },
      toolchains: { go: "from:go.mod" },
    });
    const author = createGraph().describe(profileSet({ loop: { author: "dev" } }, fix));
    expect(author.environment).toEqual({
      checks: [{ id: "go", argv: ["go", "version"] }],
      prepare: [{ id: "generate", argv: ["make", "generate"] }],
      teardown: [{ id: "cluster", argv: ["sh", "-c", "true"] }],
      pinnedFiles: [{ path: "CONTRIBUTING.md", sha256: "0".repeat(64) }],
    });
    expect(author.toolchains).toEqual({ go: "from:go.mod" });
    const contributor = createGraph().describe(profileSet({ holds: "label", loop: { author: "dev" } }, fix));
    expect(contributor.environment).toBeUndefined();
    expect(contributor.toolchains).toBeUndefined();
    expect(contributor.defaultBudgets).toEqual(author.defaultBudgets);
    expect(contributor.agentRoles).toEqual(author.agentRoles);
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
