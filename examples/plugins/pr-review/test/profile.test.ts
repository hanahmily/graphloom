// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { DEFAULT_TS_IMAGE, resolveSandbox } from "../src/kit/coverage.js";
import { createGraph, definitionFor } from "../src/graph.js";
import { parseProfile, ProfileError } from "../src/kit/profile.js";
import { requestedPull } from "../src/kit/request.js";
import { BANYANDB, profileOf, SHIPPED_BANYANDB } from "./support.js";

const refused = (over: Record<string, unknown>): string => {
  try {
    parseProfile({ ...BANYANDB, ...over });
  } catch (err) {
    expect(err).toBeInstanceOf(ProfileError);
    return (err as Error).message;
  }
  throw new Error("the profile was accepted");
};

describe("the BanyanDB profile", () => {
  it("parses, with the design's defaults", () => {
    const p = profileOf();
    expect(p.project).toBe("apache/skywalking-banyandb");
    expect([p.owner, p.repo]).toEqual(["apache", "skywalking-banyandb"]);
    expect(p.limits).toEqual({ maxFiles: 150, maxPatchBytes: 1024 * 1024, maxNewSymbols: 200, hardMaxFiles: 1000, hardMaxPatchBytes: 8 * 1024 * 1024, hardMaxNewSymbols: 2000, areaMaxBytes: 256 * 1024, areaMinBytes: 16 * 1024 });
    expect(p.roles).toEqual({ reporter: "claude-code", diagrammer: "claude-code", "report-checker": "codex", questioner: "codex", answerer: "claude-code", "batch-answerer": "claude-code", "answer-checker": "codex", "reviewer-correctness": "claude-code", "reviewer-maintainability": "claude-code", "reviewer-security": "claude-code", "verifier-correctness": "codex", "verifier-maintainability": "codex", "verifier-security": "codex" });
    expect(p.review.fork.maxParentTokens).toBe(100_000);
    expect(p.metrics.coverage).toBe(true);
    expect(p.metrics.mutation.enabled).toBe(true);
    expect(p.supervisorPreference.harnesses).toEqual(["pi", "claude-code", "codex"]);
  });

  it("maps the design's sections, with their routing checked against the repository", () => {
    const p = profileOf();
    expect(p.sections.map((s) => s.id)).toEqual(["schema", "background", "config", "interfaces", "external"]);
    expect(p.description).toMatch(/checked against the repository on 2026-12-23/);
    expect(p.sections.find((s) => s.id === "external")!.routing).toEqual(["go.mod", "go.sum", "**/package.json", "**/Dockerfile*"]);
    expect(p.sections.find((s) => s.id === "schema")!.routing).toContain("api/proto/**");
  });

  it("describes a fixed stage list: Fetch, Report, Review, Draft, Publish (design-pr-review-split 4.1)", () => {
    const d = createGraph().describe(BANYANDB);
    expect(d.stages.map((s) => [s.id, s.requirementIds])).toEqual([
      ["fetch", ["pr-snapshot", "head-checked-out", "prior-ledger"]],
      ["report", ["review-context", "change-report", "measurements", "claims-checked"]],
      ["review", ["code-review", "leads-judged", "findings-proven"]],
      ["draft", ["draft-composed", "ledger-recorded"]],
      ["publish", ["review-published"]],
    ]);
    expect(d.requirements.map((r) => r.id)).toEqual(d.defaultValidators.map((b) => b.requirementId));
    expect(new Set(d.requirements.map((r) => r.id)).size).toBe(13);
    expect(d.resultContracts!.map((c) => [c.name, c.evidenceKind])).toEqual([["change-report-v1", "other"], ["change-report-revision-v1", "other"], ["diagrams-v1", "other"], ["claim-check-v1", "review"], ["pr-code-review-v2", "review"], ["pr-finding-verification-v2", "review"], ["catchup-v1", "other"]]);
  });
  it("declares pr-review's own roles with their distinctFrom pairs, the supervisor preference and the budgets", () => {
    const d = definitionFor(profileOf());
    expect(d.agentRoles).toEqual([
      { role: "reporter", harness: "claude-code", access: "read", setting: "harnesses.reporter (the report-only prelude only)" },
      { role: "diagrammer", harness: "claude-code", access: "read", setting: "harnesses.diagrammer (optional; falls back to harnesses.reporter; the report-only prelude only)" },
      { role: "report-checker", harness: "codex", access: "read", distinctFrom: ["reporter"], setting: "harnesses.report-checker (the report-only prelude only)" },
      ...(["correctness", "maintainability", "security"] as const).map((a) => ({ role: `reviewer-${a}`, harness: "claude-code", access: "read", setting: expect.stringContaining(`harnesses.reviewer-${a} (optional; the ${a} aspect's reviewer; defaults to claude-code`) })),
      ...(["correctness", "maintainability", "security"] as const).map((a) => ({ role: `verifier-${a}`, harness: "codex", access: "read", distinctFrom: [`reviewer-${a}`], setting: expect.stringContaining(`harnesses.verifier-${a} (optional;`) })),
    ]);
    expect(d.supervisor).toEqual({ harnesses: ["pi", "claude-code", "codex"] });
    expect(d.defaultBudgets).toMatchObject({ agentInvocations: 1200, jobs: 220, decisions: 240, corrections: 12 });
  });
  it("adds the graph's own environment checks to the profile's, which cannot use their ids", () => {
    const ids = definitionFor(profileOf()).environment!.checks!.map((c) => c.id);
    expect(ids).toEqual(["go", "git", "codex", "claude", "worktree", "plugin-root", "go-root", "docker-go", "docker-typescript"]);
    expect(refused({ environment: { checks: [{ id: "worktree", argv: ["true"] }] } })).toMatch(/reserved/);
    expect(refused({ environment: { checks: [{ id: "docker-go", argv: ["true"] }] } })).toMatch(/reserved/);
    // With coverage off there is no sandbox to report on.
    expect(definitionFor(profileOf({ metrics: { coverage: false } })).environment!.checks!.map((c) => c.id)).not.toContain("docker-go");
  });

  it("states honestly what the measurements requirement covers in this version", () => {
    const statement = definitionFor(profileOf()).requirements.find((r) => r.id === "measurements")!.statement;
    expect(statement).toContain("runs only in the Docker sandbox");
    expect(statement).toContain("attributed by line range from the sandbox's report");
    const off = definitionFor(profileOf({ metrics: { coverage: false } })).requirements.find((r) => r.id === "measurements")!.statement;
    expect(off).toContain("not run (coverage disabled by the profile)");
  });

  it("lets the profile budgets override the defaults", () => {
    expect(definitionFor(profileOf({ budgets: { agentInvocations: 50 } })).defaultBudgets).toMatchObject({ agentInvocations: 50, jobs: 220 });
  });
});

describe("profile refusals", () => {
  it("refuses a task with no profile, and anything that is not an object", () => {
    expect(() => parseProfile(undefined)).toThrow(/names no profile/);
    expect(() => parseProfile([])).toThrow(/JSON object/);
  });

  it("refuses unknown fields, at any level", () => {
    expect(refused({ surprise: 1 })).toMatch(/surprise is not a field/);
    expect(refused({ limits: { maxFiles: 5, nope: 1 } })).toMatch(/limits.nope/);
    expect(refused({ metrics: { generated: [], argv: ["x"] } })).toMatch(/metrics.argv/);
    expect(refused({ report: { sections: [{ id: "schema", colour: "red" }] } })).toMatch(/colour/);
  });

  it("refuses environment.prepare and environment.pinnedFiles", () => {
    expect(refused({ environment: { checks: [], prepare: [{ id: "p", argv: ["make"] }] } })).toMatch(/prepare is refused.*contributor code/);
    expect(refused({ environment: { checks: [], pinnedFiles: [{ path: "a", sha256: "0".repeat(64) }] } })).toMatch(/pinnedFiles is refused/);
    expect(refused({ environment: { checks: [], extra: 1 } })).toMatch(/environment.extra/);
  });

  it("says which later version a field belongs to, refuses rounds naming both graphs, and comments.questions", () => {
    for (const key of ["rules", "checks"]) expect(refused({ [key]: {} })).toMatch(new RegExp(`${key} is not supported in this version`));
    expect(refused({ rounds: "review-only" })).toMatch(/rounds is gone: a run of pr-intake-review is round 1.*pr-review is round 2/);
    expect(refused({ comments: { questions: true } })).toMatch(/comments.questions is not a field: no Q&A item is drafted/);
    for (const key of ["minSeverity", "nits", "maxComments", "suggestions"]) expect(refused({ comments: { [key]: 1 } })).toMatch(new RegExp(`comments.${key} is not supported in this version of pr-review`));
  });

  it("accepts the intake review's keys unread (design-pr-review-split 7.2) and reads comments.footer", () => {
    const p = profileOf({ questions: { ...(BANYANDB.questions as object), designDocs: [42], incremental: "yes" }, comments: { designPassedNote: true, footer: "Reviewed by GraphLoom." }, harnesses: { ...(BANYANDB.harnesses as object), questioner: "claude-code", answerer: "pi", "batch-answerer": "pi", "answer-checker": "claude-code" } });
    expect(p.comments).toEqual({ designPassedNote: false, footer: "Reviewed by GraphLoom." });
    expect(p.questions.designDocs).toEqual([]);
    expect(p.roles.answerer).toBe("claude-code");
    expect(refused({ comments: { footer: "<!-- graphloom-review: x -->" } })).toMatch(/comments.footer must be text/);
  });
  it("takes review.repro: on by default with the design's limits, and refuses what it cannot run", () => {
    expect(profileOf().review.repro).toEqual({ enabled: true, perFindingMs: 180_000, timeBudgetMs: 1_800_000, maxTestBytes: 16_384 });
    expect(profileOf({ review: { repro: { enabled: false, perFindingMs: 60_000 } } }).review.repro).toEqual({ enabled: false, perFindingMs: 60_000, timeBudgetMs: 1_800_000, maxTestBytes: 16_384 });
    expect(refused({ review: { repro: { enabled: "no" } } })).toMatch(/review.repro.enabled must be true or false/);
    expect(refused({ review: { repro: { perFindingMs: 5 } } })).toMatch(/review.repro.perFindingMs must be between/);
    expect(refused({ review: { repro: { maxTestBytes: 10_000_000 } } })).toMatch(/review.repro.maxTestBytes/);
    expect(refused({ review: { repro: { network: true } } })).toMatch(/review.repro.network/);
  });

  it("takes the review layer's settings: the fork bound and an aspect's rule entries over the shipped ones", () => {
    const p = profileOf({ review: { fork: { maxParentTokens: 50_000 }, aspects: { security: { rules: [{ path: "**/*.proto", rule: "Aspect: security. Proto files: review field limits." }] } } } });
    expect(p.review.fork.maxParentTokens).toBe(50_000);
    expect(p.review.rules.security).toEqual([{ path: "**/*.proto", rule: "Aspect: security. Proto files: review field limits." }]);
    expect(p.review.rules.correctness).toEqual([]);
    expect(refused({ review: { fork: { maxParentTokens: 0 } } })).toMatch(/maxParentTokens must be a positive integer/);
    expect(refused({ review: { aspects: { style: {} } } })).toMatch(/review.aspects.style is not an aspect/);
    expect(refused({ review: { aspects: { security: { rules: [{ path: "/abs", rule: "x" }] } } } })).toMatch(/repository-relative glob/);
    expect(refused({ review: { aspects: { security: { rules: [{ path: "a", rule: "x" }, { path: "a", rule: "y" }] } } } })).toMatch(/twice/);
    expect(refused({ review: { other: 1 } })).toMatch(/review.other is not a field/);
  });

  it("resolves the review layer's roles (design-pr-review-split 7.2): reviewers default to claude-code, verifiers on another harness", () => {
    const p = profileOf({ harnesses: { reporter: "claude-code", "report-checker": "codex" } });
    expect([p.roles["reviewer-correctness"], p.roles["reviewer-maintainability"], p.roles["reviewer-security"]]).toEqual(["claude-code", "claude-code", "claude-code"]);
    expect([p.roles["verifier-correctness"], p.roles["verifier-maintainability"], p.roles["verifier-security"]]).toEqual(["codex", "codex", "pi"]);
    // No sameAs: a reviewer may run on another harness than the (unread) answerer's, and its verifier follows.
    const codex = profileOf({ harnesses: { reporter: "claude-code", "report-checker": "codex", answerer: "claude-code", "reviewer-correctness": { harness: "codex", effort: "high" } } });
    expect(codex.roles["reviewer-correctness"]).toBe("codex");
    expect(codex.roleSettings["reviewer-correctness"]).toEqual({ effort: "high" });
    expect(codex.roles["verifier-correctness"]).toBe("claude-code");
    expect(refused({ harnesses: { "verifier-security": "claude-code" } })).toMatch(/verifier-security must differ from harnesses.reviewer-security \(both are claude-code\)/);
  });
  it("refuses a section that cannot be removed or a measurements section with detectors", () => {
    expect(refused({ report: { sections: [{ id: "other", remove: true }] } })).toMatch(/no section may be removed/);
    expect(refused({ report: { sections: [{ id: "measurements", routing: ["a/**"] }] } })).toMatch(/built from records/);
    expect(refused({ report: { sections: [{ id: "schema" }, { id: "schema" }] } })).toMatch(/repeats the section schema/);
  });

  it("checks detectors", () => {
    expect(refused({ report: { sections: [{ id: "config", detectors: [{ kind: "added-line", pattern: "(" }] }] } })).toMatch(/not a regular expression/);
    expect(refused({ report: { sections: [{ id: "config", detectors: [{ kind: "telepathy" }] }] } })).toMatch(/kind must be/);
    expect(refused({ report: { sections: [{ id: "config", detectors: [{ kind: "paths", globs: ["../x"] }] } ] } })).toMatch(/without "\.\."/);
  });

  it("takes a harness id or an object with the harness, model and effort, and keeps inheriting what is omitted", () => {
    expect(profileOf({ harnesses: { reporter: "claude-code", "report-checker": "codex" } }).roleSettings).toEqual({});
    // The BanyanDB profile pins Opus at high effort for the authors and medium effort for the Codex checkers.
    expect(profileOf().roleSettings).toEqual({ reporter: { model: "opus", effort: "high" }, diagrammer: { model: "opus", effort: "high" }, "report-checker": { effort: "medium" }, "reviewer-correctness": { model: "opus", effort: "high" }, "reviewer-maintainability": { model: "opus", effort: "high" }, "reviewer-security": { model: "opus", effort: "high" }, "verifier-correctness": { effort: "medium" }, "verifier-maintainability": { effort: "medium" }, "verifier-security": { effort: "medium" } });
    const p = profileOf({ harnesses: { reporter: { harness: "claude-code", model: "opus", effort: "max" }, "report-checker": { harness: "codex", effort: "minimal" } } });
    expect(p.roles).toMatchObject({ reporter: "claude-code", diagrammer: "claude-code", "report-checker": "codex", "reviewer-correctness": "claude-code", "reviewer-maintainability": "claude-code", "reviewer-security": "claude-code", "verifier-correctness": "codex", "verifier-maintainability": "codex", "verifier-security": "pi" });
    // With no diagrammer named it takes the reporter's settings.
    expect(p.roleSettings).toEqual({ reporter: { model: "opus", effort: "max" }, diagrammer: { model: "opus", effort: "max" }, "report-checker": { effort: "minimal" } });
  });
  it("refuses area-reporter: large mode has one reporter job, so the role is gone and an unknown role is refused", () => {
    const base = { reporter: { harness: "claude-code", model: "opus", effort: "high" }, "report-checker": "codex" };
    expect(refused({ harnesses: { ...base, "area-reporter": "claude-code" } })).toMatch(/harnesses\.area-reporter is not a role/);
    expect(refused({ harnesses: { ...base, "area-reporter": { harness: "claude-code", model: "sonnet", effort: "high" } } })).toMatch(/harnesses\.area-reporter is not a role/);
    expect(definitionFor(profileOf()).agentRoles!.map((r) => r.role)).not.toContain("area-reporter");
    expect(profileOf({ harnesses: base }).roles).not.toHaveProperty("area-reporter");
  });

  it("checks a role's effort against its harness, and refuses unknown keys and a Pi object", () => {
    expect(refused({ harnesses: { reporter: { harness: "claude-code", effort: "minimal" } } })).toMatch(/reporter\.effort must be one of low, medium, high, xhigh, max for claude-code/);
    expect(refused({ harnesses: { "report-checker": { harness: "codex", effort: "max" } } })).toMatch(/report-checker\.effort must be one of minimal, low, medium, high, xhigh for codex/);
    expect(refused({ harnesses: { reporter: { harness: "claude-code", temperature: 1 } } })).toMatch(/harnesses\.reporter\.temperature is not a field/);
    expect(refused({ harnesses: { "reviewer-security": { harness: "pi" } } })).toMatch(/reviewer-security\.harness must be one of claude-code, codex/);
    expect(refused({ harnesses: { reporter: { effort: "high" } } })).toMatch(/reporter\.harness must be one of/);
    expect(refused({ harnesses: { reporter: { harness: "claude-code", model: "" } } })).toMatch(/reporter\.model must be a model name/);
    // The distinct-pair rule compares harness ids, whatever the object form says.
    expect(refused({ harnesses: { "report-checker": { harness: "claude-code", effort: "low" } } })).toMatch(/report-checker must differ from harnesses.reporter/);
  });

  it("refuses two roles on one harness, naming the first unsatisfiable pair, and never a pair of the intake review's unread roles", () => {
    expect(refused({ harnesses: { "report-checker": "claude-code" } })).toMatch(/report-checker must differ from harnesses.reporter \(both are claude-code\)/);
    expect(refused({ harnesses: { reporter: "gpt" } })).toMatch(/must be one of/);
    expect(refused({ harnesses: { "reviewer-correctness": "codex", "verifier-correctness": "codex" } })).toMatch(/verifier-correctness must differ from harnesses.reviewer-correctness/);
    expect(profileOf({ harnesses: { ...(BANYANDB.harnesses as object), answerer: "codex", questioner: "codex" } }).roles.reporter).toBe("claude-code");
  });
  it("checks symbol packs: patterns must compile and name the symbol, and a profile pack overrides only the fields it names", () => {
    const pack = (over: object) => ({ symbols: { packs: [{ language: "go", globs: ["**/*.go"], ...over }] } });
    expect(refused(pack({ definitions: ["^func (?<name>"] }))).toMatch(/not a regular expression/);
    expect(refused(pack({ definitions: ["^func\\s+(\\w+)"] }))).toMatch(/must name the symbol with a \(\?<name>…\) group/);
    expect(refused(pack({ members: ["^\\s+(\\w+)\\("] }))).toMatch(/must name the symbol/);
    expect(refused(pack({ grep: 3 }))).toMatch(/grep must be a POSIX extended regular expression/);
    expect(refused({ symbols: { packs: [{ language: "go", globs: ["../x"] }] } })).toMatch(/without "\.\."/);
    expect(profileOf(pack({ definitions: ["^fn\\s+(?<name>\\w+)"], testFiles: ["**/*_spec.go"] })).symbols[0]).toMatchObject({ language: "go", testFiles: ["**/*_spec.go"] });
  });

  it("accepts roles that satisfy every pair", () => {
    expect(profileOf({ harnesses: { reporter: "pi", "report-checker": "codex" } }).roles.reporter).toBe("pi");
  });
  it("checks limits, budgets, the supervisor, privateRepos, metrics and context", () => {
    expect(refused({ limits: { maxFiles: 0 } })).toMatch(/limits.maxFiles/);
    expect(refused({ budgets: { agentInvocations: -1 } })).toMatch(/positive integer/);
    expect(refused({ budgets: { cats: 1 } })).toMatch(/not a budget/);
    expect(refused({ supervisor: { harnesses: [] } })).toMatch(/non-empty/);
    expect(refused({ supervisor: { harnesses: ["pi", "pi"] } })).toMatch(/repeat/);
    expect(refused({ privateRepos: ["nope"] })).toMatch(/owner\/name/);
    expect(refused({ metrics: { coverage: "yes" } })).toMatch(/true or false/);
    expect(refused({ metrics: { mutation: { enabled: 1 } } })).toMatch(/true or false/);
    expect(refused({ context: [{ path: "../x" }] })).toMatch(/repository-relative/);
    expect(refused({ context: [{ path: "a.md", ref: "main" }] })).toMatch(/applies only to a document from another repository/);
    expect(refused({ project: "no-slash" })).toMatch(/owner\/name/);
    expect(refused({ agent: { timeoutMs: 1e12 } })).toMatch(/at most/);
  });

  it("accepts a profile with the optional fields set", () => {
    const p = profileOf({ privateRepos: ["acme/private"], context: [{ path: "docs/design.md" }], metrics: { go: { files: ["pkg/**"] }, generated: ["**/gen/**"], coverage: false, mutation: { enabled: false, timeBudgetMs: 1000 } }, agent: { timeoutMs: 60000 }, budgets: { jobs: 10 } });
    expect(p.privateRepos).toEqual(["acme/private"]);
    expect(p.metrics.coverage).toBe(false);
    expect(p.metrics.files.go).toEqual(["pkg/**"]);
    expect(p.agentTimeoutMs).toBe(60000);
  });
});

describe("metrics.sandbox", () => {
  const digest = `golang@sha256:${"a".repeat(64)}`;

  it("pins the BanyanDB Go image by digest, and resolves the defaults the banyandb-ql bench-gates use", () => {
    const p = profileOf();
    expect(p.metrics.sandbox!.go!.image).toMatch(/^golang@sha256:[0-9a-f]{64}$/);
    expect(resolveSandbox(p, "go")).toMatchObject({ cpus: 4, memory: "8g", pids: 512, tmp: "1g", wallClockMs: 1_800_000 });
    // TypeScript has a default image, by digest; Go has none unless the profile pins one (it follows the repository's go.mod).
    expect(resolveSandbox(p, "typescript")).toMatchObject({ image: DEFAULT_TS_IMAGE, cpus: 4, memory: "8g" });
    expect(resolveSandbox(profileOf({ metrics: {} }), "go").image).toBeUndefined();
  });

  it("refuses an image that is a tag, and anything that is not a limit", () => {
    expect(refused({ metrics: { sandbox: { go: { image: "golang:1.26" } } } })).toMatch(/metrics\.sandbox\.go\.image: must be pinned by digest/);
    expect(refused({ metrics: { sandbox: { go: { image: `${digest}x` } } } })).toMatch(/pinned by digest/);
    expect(refused({ metrics: { sandbox: { go: { image: digest, cpus: 0 } } } })).toMatch(/metrics\.sandbox\.go\.cpus/);
    expect(refused({ metrics: { sandbox: { go: { image: digest, memory: "lots" } } } })).toMatch(/metrics\.sandbox\.go\.memory/);
    expect(refused({ metrics: { sandbox: { go: { image: digest, network: true } } } })).toMatch(/network is not a field/);
    expect(refused({ metrics: { sandbox: { rust: { image: digest } } } })).toMatch(/not a language with a sandbox/);
    expect(refused({ metrics: { sandbox: [] } })).toMatch(/object of per-language/);
  });

  it("accepts a limit or two over the defaults", () => {
    const p = profileOf({ metrics: { sandbox: { typescript: { image: `node@sha256:${"b".repeat(64)}`, memory: "2g", wallClockMs: 60_000 } } } });
    expect(resolveSandbox(p, "typescript")).toMatchObject({ image: `node@sha256:${"b".repeat(64)}`, memory: "2g", wallClockMs: 60_000, cpus: 4 });
  });
});

describe("metrics.sandbox.go.readOnly and setup", () => {
  const digest = `golang@sha256:${"a".repeat(64)}`;
  const go = (extra: Record<string, unknown>) => ({ metrics: { sandbox: { go: { image: digest, ...extra } } } });
  const step = { id: "gen", argv: ["sh", "-c", "echo hi"] };

  it("ships the BanyanDB profile with its tools and buf cache mounts and its two sandboxed setup commands", () => {
    const go = profileOf().metrics.sandbox!.go!;
    expect(go.readOnly).toEqual([{ name: "tools", path: "~/.graphloom/tools/banyandb/bin" }, { name: "buf-cache", path: "~/.cache/buf" }]);
    expect(go.setup!.map((s) => s.id)).toEqual(["proto", "mocks"]);
    expect(go.setup![0]!.argv.join(" ")).toMatch(/buf" generate/);
    // Generation and mocks both come from the mounted tools and the module cache: nothing is fetched.
    expect(go.setup!.map((s) => s.argv.join(" ")).join("\n")).not.toMatch(/https?:|go install|go get|git /);
    expect(resolveSandbox(profileOf(), "go").setup).toHaveLength(2);
    expect(resolveSandbox(profileOf({ metrics: { sandbox: { go: { image: digest } } } }), "go")).toMatchObject({ readOnly: [], setup: [] });
  });

  it("accepts absolute and ~/ mounts and setup commands, and keeps them in order", () => {
    const p = profileOf(go({ readOnly: [{ name: "a-b1", path: "/opt/tools" }, { name: "c", path: "~/x/y/" }], setup: [step, { id: "two", argv: ["true"] }] }));
    expect(resolveSandbox(p, "go").readOnly.map((m) => m.path)).toEqual(["/opt/tools", "~/x/y/"]);
    expect(resolveSandbox(p, "go").setup.map((s) => s.id)).toEqual(["gen", "two"]);
  });

  it("refuses mounts that are relative (the checkout), parent-relative, the root, unnamed or twice named, or that Docker could not take", () => {
    const m = (path: string, name = "t") => refused(go({ readOnly: [{ name, path }] }));
    expect(m("tools/bin")).toMatch(/readOnly\[0\]\.path .* must be absolute or start with ~\//);
    expect(m(".")).toMatch(/must be absolute/);
    expect(m("~tools")).toMatch(/must be absolute/);
    expect(m("/opt/../etc")).toMatch(/must not contain \.\./);
    expect(m("~/a/../../b")).toMatch(/must not contain \.\./);
    expect(m("/")).toMatch(/not be the filesystem root/);
    expect(m("~/")).toMatch(/not be the filesystem root/);
    expect(m("/a:b")).toMatch(/must not contain :/);
    expect(m("/a,b")).toMatch(/must not contain :/);
    expect(m("/a\nb")).toMatch(/must not contain :/);
    expect(m("/ok", "Bad Name")).toMatch(/name must match/);
    expect(m("/ok", "")).toMatch(/name must match/);
    expect(refused(go({ readOnly: [{ name: "t", path: "/a" }, { name: "t", path: "/b" }] }))).toMatch(/used twice/);
    expect(refused(go({ readOnly: [{ name: "t", path: "/a", extra: 1 }] }))).toMatch(/extra is not a field/);
    expect(refused(go({ readOnly: "/a" }))).toMatch(/must be a list/);
    expect(refused(go({ readOnly: Array.from({ length: 9 }, (_, i) => ({ name: `m${i}`, path: `/m${i}` })) }))).toMatch(/at most 8/);
  });

  it("refuses setup that is empty, has no program, repeats an id, or is for another language", () => {
    expect(refused(go({ setup: [] }))).toMatch(/setup must be a list of 1 to 8/);
    expect(refused(go({ setup: [{ id: "x", argv: [] }] }))).toMatch(/setup\[0\]\.argv must be a list of 1 to 32 strings/);
    expect(refused(go({ setup: [{ id: "x", argv: [""] }] }))).toMatch(/argv needs a program/);
    expect(refused(go({ setup: [{ id: "x", argv: [1] }] }))).toMatch(/argv must be a list/);
    expect(refused(go({ setup: [{ id: "X", argv: ["a"] }] }))).toMatch(/id must match/);
    expect(refused(go({ setup: [step, step] }))).toMatch(/used twice/);
    expect(refused(go({ setup: [{ ...step, cwd: "." }] }))).toMatch(/cwd is not a field/);
    expect(refused(go({ setup: [{ id: "x", argv: ["a".repeat(2_001)] }] }))).toMatch(/at most 2000 characters/);
    expect(refused({ metrics: { sandbox: { typescript: { image: `node@sha256:${"b".repeat(64)}`, setup: [step] } } } })).toMatch(/setup: sandboxed setup is supported for go only/);
  });
});

describe("metrics.sandbox.go.buildTags", () => {
  const digest = `golang@sha256:${"a".repeat(64)}`;
  const go = (buildTags: unknown) => ({ metrics: { sandbox: { go: { image: digest, buildTags } } } });

  it("ships BanyanDB with querymetrics, the tag its own CI passes", () => {
    expect(profileOf().metrics.sandbox!.go!.buildTags).toEqual(["querymetrics"]);
    expect(resolveSandbox(profileOf({ metrics: { sandbox: { go: { image: digest } } } }), "go").buildTags).toEqual([]);
  });

  it("accepts identifiers in order", () => {
    expect(resolveSandbox(profileOf(go(["querymetrics", "linux.amd64", "a_B1"])), "go").buildTags).toEqual(["querymetrics", "linux.amd64", "a_B1"]);
  });

  it("refuses a tag that is not an identifier, a duplicate, an empty or oversized list, and another language", () => {
    expect(refused(go(["a b"]))).toMatch(/buildTags\[0\] must be a Go build tag/);
    expect(refused(go(["ok", "a,b"]))).toMatch(/buildTags\[1\] must be a Go build tag/);
    expect(refused(go(["-x"]))).toMatch(/must be a Go build tag/);
    expect(refused(go([1]))).toMatch(/must be a Go build tag/);
    expect(refused(go(["a", "a"]))).toMatch(/used twice/);
    expect(refused(go([]))).toMatch(/1 to 16 build tags/);
    expect(refused(go(Array.from({ length: 17 }, (_, i) => `t${i}`)))).toMatch(/1 to 16 build tags/);
    expect(refused(go("a"))).toMatch(/1 to 16 build tags/);
    expect(refused({ metrics: { sandbox: { typescript: { buildTags: ["a"] } } } })).toMatch(/buildTags: build tags are supported for go only/);
  });
});

describe("metrics.sandbox.go.ginkgoLabelFilter", () => {
  const digest = `golang@sha256:${"a".repeat(64)}`;
  const go = (ginkgoLabelFilter: unknown) => ({ metrics: { sandbox: { go: { image: digest, ginkgoLabelFilter } } } });

  it("ships BanyanDB with !slow, the label filter its integration workflow passes; none by default", () => {
    expect(profileOf().metrics.sandbox!.go!.ginkgoLabelFilter).toBe("!slow");
    expect(resolveSandbox(profileOf({ metrics: { sandbox: { go: { image: digest } } } }), "go").ginkgoLabelFilter).toBeUndefined();
  });

  it("accepts the safe label-expression characters", () => {
    expect(resolveSandbox(profileOf(go("(!slow && !flaky) || a-b_c.d, x/y")), "go").ginkgoLabelFilter).toBe("(!slow && !flaky) || a-b_c.d, x/y");
    expect(resolveSandbox(profileOf(go("a".repeat(200))), "go").ginkgoLabelFilter).toHaveLength(200);
  });

  it("refuses an empty, blank, oversized, non-string or unsafe filter, and another language", () => {
    const shape = /ginkgoLabelFilter must be a non-empty string of at most 200 characters/;
    expect(refused(go(""))).toMatch(shape);
    expect(refused(go("  "))).toMatch(shape);
    expect(refused(go("a".repeat(201)))).toMatch(shape);
    expect(refused(go(1))).toMatch(shape);
    for (const bad of ["a;b", "$(id)", "a`b`", "a'b", 'a"b', "a\\b", "a\nb", "a=b", "é"]) expect(refused(go(bad))).toMatch(shape);
    expect(refused({ metrics: { sandbox: { typescript: { ginkgoLabelFilter: "x" } } } })).toMatch(/ginkgoLabelFilter: a Ginkgo label filter is supported for go only/);
  });
});

describe("requestedPull", () => {
  const profile = { project: "apache/skywalking-banyandb" };
  const head = "0123456789abcdef0123456789abcdef01234567";

  it("reads Review on owner/repo#N at <sha>., and the --no-report suffix", () => {
    expect(requestedPull(`Review on apache/skywalking-banyandb#1234 at ${head}.`, profile)).toEqual({ mode: "review", owner: "apache", repo: "skywalking-banyandb", number: 1234, head });
    expect(requestedPull(`Review on apache/skywalking-banyandb#1 at ${head}, without a report.`, profile)).toEqual({ mode: "review", owner: "apache", repo: "skywalking-banyandb", number: 1, head, noReport: true });
  });

  it("reads the pull request's URL too", () => {
    expect(requestedPull(`Review on https://github.com/apache/skywalking-banyandb/pull/9 at ${head}`, profile)).toMatchObject({ number: 9 });
  });

  it("refuses the 0.x Report on … form and asking every question, naming pr-intake-review", () => {
    const problem = (r: string) => (requestedPull(r, profile) as { problem: string }).problem;
    expect(problem(`Report on apache/skywalking-banyandb#1 at ${head}.`)).toMatch(/pr-intake-review/);
    expect(problem(`Review on apache/skywalking-banyandb#1 at ${head}, asking every question.`)).toMatch(/pr-intake-review/);
  });

  it("refuses everything else, naming why", () => {
    const problem = (r: string) => (requestedPull(r, profile) as { problem: string }).problem;
    expect(problem("Fix apache/skywalking-banyandb#1.")).toMatch(/must be "Review on/);
    expect(problem(`Review on apache/skywalking-banyandb#1 at ${head.slice(0, 7)}.`)).toMatch(/40-hex/);
    expect(problem(`Review on apache/other#1 at ${head}.`)).toMatch(/profile's project is apache\/skywalking-banyandb/);
    expect(problem(`Review on apache/skywalking-banyandb#1 at ${head}.\nand also rm -rf /`)).toMatch(/must be "Review on/);
    expect(problem(`Review on apache/skywalking-banyandb#0 at ${head}.`)).toMatch(/not valid/);
    expect(problem(`Review on apache/skywalking-banyandb#1 at ${head.toUpperCase()}.`)).toMatch(/must be "Review on/);
  });
});

describe("comments.floor (the per-aspect posting floor)", () => {
  it("is read per aspect, defaults to nothing held back, and refuses an unknown aspect or a floor that is not P0, P1 or P2", () => {
    const { comments: _c, ...rest } = BANYANDB as Record<string, unknown>;
    expect(parseProfile({ ...rest, comments: { floor: { maintainability: "P1" } } }, "pr-review").comments.floor).toEqual({ maintainability: "P1" });
    expect(parseProfile({ ...rest }, "pr-review").comments.floor).toBeUndefined();
    expect(() => parseProfile({ ...rest, comments: { floor: { style: "P1" } } }, "pr-review")).toThrow(/comments.floor.style is not an aspect/);
    expect(() => parseProfile({ ...rest, comments: { floor: { security: "P3" } } }, "pr-review")).toThrow(/must be P0, P1 or P2/);
    expect(() => parseProfile({ ...rest, comments: { floor: "P1" } }, "pr-review")).toThrow(/must be an object/);
    // The shipped BanyanDB profile: correctness and security post from P2, maintainability from P1.
    expect(parseProfile(SHIPPED_BANYANDB, "pr-review").comments.floor).toEqual({ correctness: "P2", security: "P2", maintainability: "P1" });
  });
});
