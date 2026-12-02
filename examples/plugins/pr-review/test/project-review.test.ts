// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { effectiveRules } from "../src/kit/aspects.js";
import { parseProfile, ProfileError } from "../src/kit/profile.js";
import { mergeDocuments, parseProjectReview, profileFor, ProjectReviewError } from "../src/kit/projectreview.js";
import { documentLines } from "../src/reviewprompts.js";
import { BANYANDB } from "./support.js";

const SHARED = {
  context: [{ path: "docs/design/storage.md" }, { repo: "owner/notes", path: "docs/plan.md", ref: "main" }],
  designDocs: ["docs/concept/**/*.md"],
  principles: { path: "skills/design-principles/SKILL.md" },
  rules: { correctness: [{ path: "**/*.go", rule: "Beyond the diff's own correctness, review what the change breaks." }], security: [{ path: "banyand/liaison/**", rule: "Check every limit a request can exceed." }] },
};
/** The shipped profile without its own principles file, which the shared section then names. */
const base = (): Record<string, unknown> => {
  const p = structuredClone(BANYANDB) as Record<string, unknown>;
  const { principles: _drop, ...questions } = p.questions as Record<string, unknown>;
  return { ...p, questions };
};
const refused = (config: unknown, graph: "pr-review" | "pr-design-review" = "pr-review"): string => {
  try {
    parseProfile(config, graph);
  } catch (err) {
    expect(err).toBeInstanceOf(ProfileError);
    return (err as Error).message;
  }
  throw new Error("the profile was accepted");
};

describe("the shared review profile in pr-review (projectReview)", () => {
  it("is empty for the shipped profile, which reads as before", () => {
    const p = parseProfile(BANYANDB);
    expect(p.projectReview.context).toEqual([]);
    expect(p.questions.principles).toEqual({ path: "skills/design-principles/SKILL.md" });
  });

  it("puts its rules before the aspect's own entries, its principles in questions.principles and keeps its documents", () => {
    const p = parseProfile({ ...base(), projectReview: SHARED, review: { aspects: { security: { rules: [{ path: "**/*.proto", rule: "Proto field limits." }] } } } });
    expect(p.review.rules.correctness).toEqual(SHARED.rules.correctness);
    expect(p.review.rules.security.map((e) => e.path)).toEqual(["banyand/liaison/**", "**/*.proto"]);
    // The shared Go entry replaces the shipped one in its place; the added security entries go first.
    expect(effectiveRules("correctness", p.review.rules.correctness).find((e) => e.path === "**/*.go")!.rule).toBe(SHARED.rules.correctness[0]!.rule);
    expect(effectiveRules("security", p.review.rules.security).slice(0, 2).map((e) => e.path)).toEqual(["banyand/liaison/**", "**/*.proto"]);
    expect(p.questions.principles).toEqual({ path: "skills/design-principles/SKILL.md" });
    expect(p.projectReview.designDocs).toEqual(["docs/concept/**/*.md"]);
    expect(p.context).toEqual(SHARED.context);
  });

  it("refuses a principles file in both places and a rule path said twice", () => {
    expect(refused({ ...BANYANDB, projectReview: SHARED })).toMatch(/questions\.principles and projectReview\.principles both name a principles file/);
    expect(refused({ ...base(), projectReview: SHARED, review: { aspects: { correctness: { rules: [{ path: "**/*.go", rule: "again" }] } } } })).toMatch(/review\.aspects\.correctness\.rules and projectReview\.rules\.correctness both have the path "\*\*\/\*\.go"/);
    expect(refused({ ...base(), projectReview: { rules: { style: [] } } })).toMatch(/^pr-review profile: projectReview\.rules\.style is not an aspect/);
    expect(refused({ ...base(), projectReview: { rules: { security: [{ path: "a", rule: "x" }, { path: "a", rule: "y" }] } } })).toMatch(/projectReview\.rules\.security has the path "a" twice/);
    expect(refused({ ...base(), projectReview: { designDocs: ["../x.md"] } })).toMatch(/projectReview\.designDocs globs are repository-relative/);
  });

  it("names the documents in the reviewer's assignment, and nothing when there are none", () => {
    const lines = documentLines({ designDocs: SHARED.designDocs, context: SHARED.context }).join("\n");
    expect(lines).toContain("Design and architecture documents the project's review profile names");
    expect(lines).toContain("docs/concept/**/*.md");
    expect(lines).toContain("Context documents the project's review profile names");
    expect(lines).toContain("docs/design/storage.md, owner/notes:docs/plan.md@main");
    expect(documentLines({ designDocs: [], context: [] })).toEqual([]);
    expect(documentLines(undefined)).toEqual([]);
  });
});

describe("profile sets", () => {
  const set = { description: "every graph", projectReview: SHARED, graphs: { "pr-review": base(), "issue-fix": { name: "banyandb", environment: { prepare: [] } } } };

  it("reads the review graph's own entry with the set's projectReview; issue-fix's keys stay in its entry", () => {
    const p = parseProfile(set);
    expect(p.name).toBe("banyandb");
    expect(p.review.rules.security[0]!.path).toBe("banyand/liaison/**");
  });

  it("lets a review graph without its own entry read the other review graph's", () => {
    const p = parseProfile(set, "pr-design-review");
    expect(p.questions.designDocs).toEqual(["docs/concept/**/*.md"]);
    expect(p.context).toEqual(SHARED.context);
    expect(p.questions.principles).toEqual({ path: "skills/design-principles/SKILL.md" });
  });

  it("refuses a set without an entry, an entry with its own section, and a key the set does not have", () => {
    expect(refused({ graphs: { "issue-fix": {} } })).toMatch(/the profile set has no pr-review profile under graphs \(it has issue-fix\)/);
    expect(refused({ graphs: { "issue-fix": {} } }, "pr-design-review")).toMatch(/^pr-design-review profile: the profile set has no pr-design-review profile/);
    expect(refused({ ...set, graphs: { "pr-review": { ...base(), projectReview: SHARED } } })).toMatch(/graphs\.pr-review\.projectReview: the set's projectReview is every graph's/);
    expect(refused({ ...set, project: "a/b" })).toMatch(/project is not a profile set field/);
    expect(refused({ graphs: {} })).toMatch(/graphs must be an object of profiles by graph id/);
    expect(refused({ graphs: { "pr-review": { graphs: {} } } })).toMatch(/graphs\.pr-review is a profile, not another set/);
  });

  it("passes a profile that is not a set through unchanged", () => {
    const p = { name: "x" };
    expect(profileFor(p, "pr-review")).toBe(p);
    expect(profileFor(undefined, "issue-fix")).toBeUndefined();
  });
});

describe("the section's parser", () => {
  it("checks every field and names the first problem", () => {
    expect(parseProjectReview(undefined).rules.maintainability).toEqual([]);
    expect(() => parseProjectReview([])).toThrow(ProjectReviewError);
    expect(() => parseProjectReview({ context: [{ path: "a.md", ref: "main" }] })).toThrow(/ref applies only to a document from another repository/);
    expect(() => parseProjectReview({ context: [{ path: "a.md" }, { path: "a.md" }] })).toThrow(/repeats a\.md/);
    expect(() => parseProjectReview({ principles: { path: "P.md", ref: "-x" } })).toThrow(/projectReview\.principles\.ref must be a git ref name/);
  });

  it("merges documents by name, the first list first", () => {
    expect(mergeDocuments([{ path: "a" }, { path: "b" }], [{ path: "b" }, { repo: "o/r", path: "b" }])).toEqual([{ path: "a" }, { path: "b" }, { repo: "o/r", path: "b" }]);
  });
});
