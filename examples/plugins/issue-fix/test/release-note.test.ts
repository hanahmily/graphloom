// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { validateResultShape } from "@graphloom/sdk";
import { describe, expect, it } from "vitest";
import {
  createGraph,
  DECISION_RECORD_SCHEMA,
  implementInstruction,
  MAX_NOTE_LINE_CHARS,
  MAX_NOTE_LINES,
  parseProfile,
  parseReleaseNote,
  ProfileError,
  pullRequestDescription,
  readSection,
  releaseNoteOf,
  releaseNoteResult,
  shippedProfile,
  type DecisionRecord,
} from "../src/index.js";

const SHIPPED = shippedProfile("banyandb") as { pullRequest: Record<string, unknown> } & Record<string, unknown>;
const HEADING = "Release note";
const profileWith = (pullRequest: Record<string, unknown>) => parseProfile({ ...SHIPPED, pullRequest });
const PULL_REQUEST = { checklist: ["- [x] Tests."], footer: ["Fixes {issue}."], e2eNote: "End-to-end tests were not run." };
const PLAIN = profileWith(PULL_REQUEST);
const NOTED = profileWith({ ...PULL_REQUEST, releaseNote: { heading: HEADING } });
const PRIVATE = profileWith({ checklist: [], footer: [], reference: { style: "implements", subject: "the plan" }, releaseNote: { heading: HEADING } });
const NOTE = "Running actions are reported as running.";
const RECORD: DecisionRecord = {
  status: "ready",
  summary: "A round's report.",
  change: "The scheduler reports a running action as running.",
  title: "Report running actions",
  test: { package: "./pkg/timestamp", name: "TestStatus", expectedValueSource: "the issue" },
  productionCaller: "pkg/timestamp.Status",
  decisions: [{ point: "What to report", tier: "behaviour", options: ["timed out", "running"], chosen: "running", basis: "The issue says so." }],
  openQuestions: ["Should the metric count running actions?"],
  followUps: ["Consider a metric."],
  needsE2E: true,
  releaseNote: NOTE,
};
const ARGS = { issue: 7, issueTitle: "Scheduler status", base: "abcdef1234567890", review: "Reviewed.", dismissed: ["F1: refuted"] };
const bodyOf = (profile = NOTED, record: DecisionRecord = RECORD) => pullRequestDescription(profile, { ...ARGS, record });
const noteOf = (releaseNote: unknown, profile = NOTED, issueTitle = ARGS.issueTitle) => releaseNoteOf(profile, { issue: 7, issueTitle, record: { ...RECORD, releaseNote } });

describe("the release note section (pullRequest.releaseNote, 0.44.0)", () => {
  it("leaves the body, byte for byte, what 0.43.3 wrote for a profile without the setting, whatever the record says", () => {
    // Printed by issue-fix 0.43.3 for this profile and record.
    expect(bodyOf(PLAIN)).toBe(
      [
        "### Fix apache/skywalking#7: Scheduler status",
        "- [x] Tests.",
        "",
        "## Summary",
        "The scheduler reports a running action as running.",
        "",
        "## Decisions",
        "- What to report: running. The issue says so. Alternatives: timed out.",
        "",
        "## Open questions",
        "This change leaves these behaviours unchanged:",
        "- Should the metric count running actions?",
        "",
        "## Follow-ups",
        "- Consider a metric.",
        "",
        "## Test plan",
        "- TestStatus in `./pkg/timestamp` fails by assertion on abcdef123456 with only the test files applied, and passes with the fix.",
        "- `make test-ci` for the changed packages, `make build`, `make lint` and `make check` pass.",
        "- Reviewed.",
        "- Critical or high review findings an independent verifier refuted; overrule any that is wrong:",
        "  - F1: refuted",
        "- End-to-end tests were not run.",
        "",
        "Fixes apache/skywalking#7.",
      ].join("\n"),
    );
    expect(releaseNoteOf(PLAIN, { issue: 7, issueTitle: "t", record: RECORD })).toBeUndefined();
    expect(implementInstruction(PLAIN, { issue: 7, plan: RECORD })).not.toContain("- releaseNote:");
  });

  it("puts the section between the checklist and the Summary, and changes nothing else", () => {
    expect(bodyOf()).toBe(bodyOf(PLAIN).replace("\n\n## Summary", `\n\n### Release note\n\n${NOTE}\n\n## Summary`));
    expect(bodyOf(NOTED, { ...RECORD, releaseNote: "- One.\n- Two." })).toContain("\n\n### Release note\n\n- One.\n- Two.\n\n## Summary\n");
    expect(bodyOf(NOTED, { ...RECORD, releaseNote: "none" })).toContain("\n\n### Release note\n\nNONE\n\n## Summary\n");
    // The heading is the profile's own.
    expect(bodyOf(profileWith({ ...PULL_REQUEST, releaseNote: { heading: "User impact" } }))).toContain(`\n\n### User impact\n\n${NOTE}\n\n## Summary\n`);
  });

  it("asks the implementer for the note, in the user's terms, only where the profile asks for it", () => {
    const prompt = implementInstruction(NOTED, { issue: 7, plan: RECORD });
    expect(prompt).toContain('- releaseNote: the "Release note" section of the pull request, for the people who use apache/skywalking-banyandb');
    expect(prompt).toContain("Give exactly NONE when they notice nothing");
    expect(prompt).not.toContain("no issue number or tracker");
    expect(implementInstruction(PRIVATE, { issue: 7, plan: RECORD })).toContain("no issue number or tracker");
  });

  it("never fails the record's contract, whatever its type: the harness would stop the implementer's job for it", () => {
    const schema = JSON.parse(DECISION_RECORD_SCHEMA) as Record<string, unknown>;
    expect(schema).toHaveProperty("properties.releaseNote");
    const { releaseNote: _none, ...without } = RECORD;
    for (const record of [without, ...[NOTE, null, 7, ["One."], { text: "x" }].map((releaseNote) => ({ ...RECORD, releaseNote }))]) expect(validateResultShape(record, schema), JSON.stringify(record)).toEqual([]);
  });

  it("reads the implementer's text as Markdown lines: list markers and blank lines start one, wrapped text does not", () => {
    expect(parseReleaseNote("Fix a\nbug.")).toEqual({ lines: ["Fix a bug."] });
    expect(parseReleaseNote("- One\r\n  more.\n* Two.\n\n1. Three.\n\n•  Four.")).toEqual({ lines: ["One more.", "Two.", "Three.", "Four."] });
    expect(parseReleaseNote(["One.", "- Two."])).toEqual({ lines: ["One.", "Two."] });
    for (const none of [["NONE"], "NONE", "none.", "- `NONE`", " N/A \n"]) expect(parseReleaseNote(none), String(none)).toEqual({ lines: [] });
  });

  it("refuses a note a release script would misread, and then leaves the section out rather than fail", () => {
    const refused: Array<[string, unknown, RegExp]> = [
      ["missing", undefined, /gives no release note/],
      ["null", null, /gives no release note/],
      ["not text", { text: "x" }, /is not text/],
      ["a list that is not all text", ["x", 7], /is not text/],
      ["empty", " \n ", /gives no release note/],
      ["a heading that ends the section", "Fix a bug.\n## Tests\nMore.", /more than plain lines: "## Tests"/],
      ["a heading that fakes it", "### Release note\nFix a bug.", /more than plain lines/],
      ["a code fence", "```\nFix a bug.\n```", /more than plain lines/],
      ["a rule", "Fix a bug.\n\n---", /more than plain lines/],
      ["a task", "- [ ] Fix a bug.", /more than plain lines/],
      ["a footer line", "Fix a bug.\nCo-authored-by: x <x@example.com>", /more than plain lines/],
      ["a comment", "Fix a bug. <!-- hidden -->", /would not read the release note back/],
      ["a comment never closed", "Fix a bug <!-- and the rest", /would not read the release note back/],
      ["a comment over two lines", "Fix a bug. <!-- a\nb -->", /would not read the release note back/],
      ["HTML", "Fix <details> handling.", /would not read the release note back/],
      ["NONE and more", "- NONE\n- Fix a bug.", /NONE beside other text/],
      ["control characters", "Fix \u001b[31ma bug.", /control or invisible/],
      ["a text direction mark", "Fix \u202ea bug.", /control or invisible/],
      ["too many lines", Array.from({ length: MAX_NOTE_LINES + 1 }, (_, i) => `- Line ${i}.`).join("\n"), /has 6 lines, more than 5/],
      ["too long a line", "x".repeat(MAX_NOTE_LINE_CHARS + 1), /has 301 characters, more than 300/],
      ["the run's bookkeeping", "I fixed the scheduler.", /the run's own work/],
      ["a finding id", "Resolves F1 of the review.", /the run's own work/],
    ];
    for (const [name, value, why] of refused) {
      expect(noteOf(value), name).toEqual({ problem: expect.stringMatching(why) });
      expect(bodyOf(NOTED, { ...RECORD, releaseNote: value }), name).toBe(bodyOf(PLAIN));
    }
    // Markup quoted as code is text.
    for (const kept of ["Accept `<!--` in values.", "`map<string, int>` tags work.", "Queries with a < b no longer fail."]) expect(noteOf(kept), kept).toEqual({ lines: [kept] });
  });

  it("keeps a private tracker out: a note that names the issue, its repository or a bare number is refused", () => {
    const { owner, repo } = PRIVATE.issues;
    for (const leak of [`Fix ${owner}/${repo}#7.`, `See https://github.com/${owner}/${repo}/issues/7.`, "Fix the crash of #7.", "Fix GH-7."]) {
      expect(noteOf(leak, PRIVATE), leak).toEqual({ problem: expect.stringContaining("names the private issue") });
      expect(bodyOf(PRIVATE, { ...RECORD, releaseNote: leak }), leak).not.toContain(`### ${HEADING}`);
    }
    expect(noteOf(NOTE, PRIVATE)).toEqual({ lines: [NOTE] });
    // A public issue may be named.
    expect(noteOf(`Fix ${owner}/${repo}#7.`)).toEqual({ lines: [`Fix ${owner}/${repo}#7.`] });
  });

  it("leaves the section out when the issue's title would hide it", () => {
    expect(noteOf(NOTE, NOTED, "Parse <!-- in values")).toEqual({ problem: expect.stringContaining("would not read the release note back") });
  });

  it("is read back whatever the rest of the body holds: a second heading, an open fence, an open comment", () => {
    const body = bodyOf(NOTED, { ...RECORD, change: "Text.\n\n### Release note\nFake.\n\n```\nopen fence\n<!-- open comment" });
    expect(readSection(body, HEADING)).toEqual([NOTE]);
  });

  it("reads a section as apache/skywalking-banyandb's release script does (its own test cases)", () => {
    const cases: Array<[string, string[] | undefined]> = [
      ["## Summary\n- not this\r\n\r\n### Release Note\r\n\r\nFix a\r\nbug.\r\n\r\n### Tests\n- nor this", ["Fix a bug."]],
      ["## Release note:\n- One\n  more.\n* Two.\n\n1. Three.\n\nFour.", ["One more.", "Two.", "Three.", "Four."]],
      ["### Release note\n\nNONE\n", []],
      ["### Release note\n\n```release-note\nNONE\n```\n", []],
      ["", undefined],
      ["## Summary\ntext", undefined],
      ["### Release note\n<!-- one line,\nor NONE -->\n", undefined],
      ["### Release note\n<!-- open", undefined],
      ["### Release note\nFix it.\n- [ ] Fixes an issue.", ["Fix it."]],
      ["### Release note\nFix it.\n\n---\nBy a tool", ["Fix it."]],
      ["### Release note\nNONE\n\n🤖 Generated with a tool", []],
      ["```\n### Release note\nExample.\n```\n### Release note\nReal.", ["Real."]],
      ["### Release note\n- Accept `<!--` in values.\n- Fix B. <!-- `hint` -->", ["Accept `<!--` in values.", "Fix B."]],
      ["### Release note\nFix A.\n```\n---\n<!--\n```\nFix B.", ["Fix A.", "--- &lt;!--", "Fix B."]],
      ["### Release note\n- # Big <script>x</script> `a <b>` \u001b[31mred\u202e", ["Big &lt;script>x&lt;/script> `a <b>` [31mred"]],
    ];
    for (const [body, read] of cases) expect(readSection(body, HEADING), JSON.stringify(body)).toEqual(read);
  });

  it("says in the result what the note is, that there is none and why, and that an open pull request has an earlier one", () => {
    expect(releaseNoteResult(HEADING, { lines: ["One.", "Two."] }, bodyOf(NOTED, { ...RECORD, releaseNote: "- One.\n- Two." }))).toBe("release note: One. / Two.");
    expect(releaseNoteResult(HEADING, { lines: [] }, bodyOf(NOTED, { ...RECORD, releaseNote: "NONE" }))).toBe("release note: NONE");
    const none = releaseNoteResult(HEADING, { problem: "why" }, bodyOf(PLAIN));
    expect(none).toBe('the pull request body has no "Release note" section, so release tooling may use the pull request\'s title instead: why');
    // The Summary's own heading is what a script would read then: the result says so.
    expect(releaseNoteResult(HEADING, { problem: "why" }, bodyOf(PLAIN, { ...RECORD, change: "Text.\n\n### Release note\nFake." }))).toBe(`${none}; its other text holds a "Release note" heading of its own, which release tooling may read: Fake.`);
    expect(releaseNoteResult(HEADING, { lines: [NOTE] }, bodyOf(), bodyOf())).toBe(`release note: ${NOTE}`);
    expect(releaseNoteResult(HEADING, { lines: [NOTE] }, bodyOf(), bodyOf(NOTED, { ...RECORD, releaseNote: "Old." }))).toBe(`update the open pull request's description, whose "Release note" section is an earlier one (Old.); release note: ${NOTE}`);
    expect(releaseNoteResult(HEADING, { lines: [NOTE] }, bodyOf(), bodyOf(PLAIN))).toBe(`update the open pull request's description, whose "Release note" section is missing; release note: ${NOTE}`);
  });

  it("is a heading and nothing else in the profile, independent of the changelog", () => {
    for (const releaseNote of [true, {}, { heading: "" }, { heading: 7 }, { heading: "### Release note" }, { heading: "Release note:" }, { heading: "Release\nnote" }, { heading: "Release  note" }, { heading: "<b>" }, { heading: "x".repeat(81) }, { heading: HEADING, required: true }]) {
      expect(() => profileWith({ ...PULL_REQUEST, releaseNote }), JSON.stringify(releaseNote)).toThrow(ProfileError);
    }
    const changelog = { path: "CHANGES.md", rule: "first-release-section-entry" };
    const both = parseProfile({ ...SHIPPED, changelog });
    expect(both).toMatchObject({ changelog, pullRequest: { releaseNote: { heading: HEADING } } });
    const definition = createGraph().describe({ ...SHIPPED, changelog });
    expect(definition.requirements.map((r) => r.id)).toContain("changelog-entry");
    // The setting adds no node, edge or requirement.
    const { releaseNote: _on, ...off } = SHIPPED.pullRequest;
    expect(createGraph().describe(SHIPPED)).toEqual(createGraph().describe({ ...SHIPPED, pullRequest: off }));
  });

  it("is what the shipped banyandb profile uses, in place of a changelog entry", () => {
    const profile = parseProfile(SHIPPED);
    expect(profile.changelog).toBeUndefined();
    expect(profile.pullRequest.releaseNote).toEqual({ heading: HEADING });
    expect(bodyOf(profile)).not.toContain("CHANGES");
    expect(implementInstruction(profile, { issue: 7, plan: RECORD })).not.toContain("CHANGES.md");
    for (const other of ["canopy", "banyandb-ql", "graphloom"] as const) expect(parseProfile(shippedProfile(other)).pullRequest.releaseNote, other).toBeUndefined();
  });
});
