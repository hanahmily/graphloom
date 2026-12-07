// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/** The review kit's changelog merge, relocation and check (kit/changelog.ts; docs/design-pr-maintain.md §13.5). */
import { describe, expect, it } from "vitest";
import type { EvidenceRecord } from "@graphloom/sdk";
import { addedEntries, changelogStep, changelogWriteCommand, checkChangelog, settleChangelog, CHANGELOG_WRITE_COMMAND } from "../src/kit/changelog.js";

/** A `-U0` diff adding `lines` (each a file line). */
const adds = (...lines: string[]): string => `diff --git a/CHANGES.md b/CHANGES.md\n--- a/CHANGES.md\n+++ b/CHANGES.md\n@@ -5,0 +6,${lines.length} @@\n${lines.map((l) => `+${l}`).join("\n")}\n`;
/** A conflict as `git merge-tree <base> <change>` writes it: the base's side first. */
const conflict = (base: string[], change: string[]): string => ["<<<<<<< base", ...base, "=======", ...change, ">>>>>>> change"].join("\n");

const doc = (...parts: string[]): string => `${parts.join("\n")}\n`;
const HEAD = ["# Changes by Version", "", "Release Notes.", ""];

describe("addedEntries", () => {
  it("reads entries with their continuation lines, the headings added, and anything else as an edit", () => {
    const a = addedEntries(adds("### Bugs", "", "- Fix the widget", "  so it spins.", "- Second."));
    expect(a.entries.map((e) => e.key)).toEqual(["- Fix the widget so it spins.", "- Second."]);
    expect(a.entries[0]!.lines).toEqual(["- Fix the widget", "  so it spins."]);
    expect(a.headings).toEqual(["Bugs"]);
    expect(a.edits).toEqual([]);
    expect(a.complete).toBe(true);
    const edit = addedEntries("@@ -6 +6 @@\n-- Old text.\n+- New text.\n");
    expect(edit.edits).toEqual(['removes "- Old text."']);
    expect(addedEntries("@@ -6,0 +6 @@\n+Some prose.\n").edits).toEqual(['adds "Some prose."']);
    // An indented line added to an entry the change did not add extends an existing entry: an edit.
    expect(addedEntries("@@ -6,0 +7 @@\n+  more words.\n").edits).toHaveLength(1);
    expect(addedEntries(`${adds("- A.")}\n... (300 more characters)`).complete).toBe(false);
  });
});

describe("settleChangelog: the deterministic merge", () => {
  it("both sides add an entry to the first section: the base's file with the change's entry, no duplicate", () => {
    const text = doc(...HEAD, "## 0.9.0", "", "### Bugs", "", "- Old fix.", conflict(["- Base fix."], ["- Change fix."]), "", "## 0.8.0", "", "- Released.");
    const r = settleChangelog({ text, change: addedEntries(adds("- Change fix.")), base: addedEntries(adds("- Base fix.")) });
    expect(r.kind).toBe("merged");
    expect((r as { text: string }).text).toBe(doc(...HEAD, "## 0.9.0", "", "### Bugs", "", "- Old fix.", "- Base fix.", "- Change fix.", "", "## 0.8.0", "", "- Released."));
    expect(checkChangelog({ text: (r as { text: string }).text, change: addedEntries(adds("- Change fix.")), base: addedEntries(adds("- Base fix.")), baseline: text })).toMatchObject({ ok: true });
  });

  it("the same entry on both sides (whitespace aside) is kept once", () => {
    const text = doc(...HEAD, "## 0.9.0", "", conflict(["- Fix   the widget."], [" - Fix the widget. "]), "", "## 0.8.0", "", "- Released.");
    const r = settleChangelog({ text, change: addedEntries(adds(" - Fix the widget. ")), base: addedEntries(adds("- Fix   the widget.")) });
    expect(r.kind).toBe("merged");
    const out = (r as { text: string }).text;
    expect(out).toBe(doc(...HEAD, "## 0.9.0", "", "- Fix   the widget.", "", "## 0.8.0", "", "- Released."));
    expect(checkChangelog({ text: out, change: addedEntries(adds(" - Fix the widget. ")), base: addedEntries(adds("- Fix   the widget.")), baseline: text })).toMatchObject({ ok: true });
  });

  it("does not apply when both sides edited one entry differently", () => {
    const text = doc(...HEAD, "## 0.9.0", "", conflict(["- Fix the widget (base)."], ["- Fix the widget (change)."]), "");
    const r = settleChangelog({ text, change: addedEntries("@@ -6 +6 @@\n-- Fix the widget.\n+- Fix the widget (change).\n") });
    expect(r).toMatchObject({ kind: "not-applicable", reason: expect.stringContaining('removes "- Fix the widget."') });
  });

  it("does not apply to a file that is not sectioned bullets", () => {
    const flat = doc("# Changes", "", conflict(["- A."], ["- B."]));
    expect(settleChangelog({ text: flat, change: addedEntries(adds("- B.")) })).toMatchObject({ kind: "not-applicable", reason: expect.stringContaining('no "## " section') });
    const prose = doc("## 0.9.0", "", "We fixed things this release:", conflict(["- A."], ["- B."]));
    expect(settleChangelog({ text: prose, change: addedEntries(adds("- B.")) })).toMatchObject({ kind: "not-applicable", reason: expect.stringContaining("neither a heading, a list entry nor blank") });
    expect(settleChangelog({ text: doc("## 0.9.0", "<<<<<<< base", "- A."), change: addedEntries(adds("- B.")) })).toMatchObject({ kind: "not-applicable", reason: expect.stringContaining("not closed") });
  });

  it("places an entry in the subsection the change put it in, and creates a missing one only when the file uses that heading", () => {
    // The change added under Bugs, the base under Features; the conflict is at the section's end.
    const text = doc("## 0.9.0", "", "### Features", "", "- Feature one.", conflict(["- Feature two."], ["", "### Bugs", "", "- Change fix."]), "", "## 0.8.0", "", "### Bugs", "", "- Old.");
    const r = settleChangelog({ text, change: addedEntries(adds("", "### Bugs", "", "- Change fix.")), base: addedEntries(adds("- Feature two.")) });
    expect(r.kind).toBe("merged");
    expect((r as { text: string }).text).toBe(doc("## 0.9.0", "", "### Features", "", "- Feature one.", "- Feature two.", "", "### Bugs", "", "- Change fix.", "", "## 0.8.0", "", "### Bugs", "", "- Old."));
    // An existing subsection: appended after its last entry, before the next subsection.
    const both = doc("## 0.9.0", "", "### Features", "", "- F.", "", "### Bugs", "", "- B1.", conflict(["- B2."], ["- Change fix."]), "", "## 0.8.0", "", "- Old.");
    const placed = settleChangelog({ text: both, change: addedEntries(adds("- Change fix.")), base: addedEntries(adds("- B2.")) });
    expect((placed as { text: string }).text).toBe(doc("## 0.9.0", "", "### Features", "", "- F.", "", "### Bugs", "", "- B1.", "- B2.", "- Change fix.", "", "## 0.8.0", "", "- Old."));
  });

  it("keeps a multi-line entry whole", () => {
    const text = doc("## 0.9.0", "", "### Bugs", "", conflict(["- Base fix", "  over two lines."], ["- Change fix", "  over two lines", "  and three."]), "", "## 0.8.0", "", "- Old.");
    const change = addedEntries(adds("- Change fix", "  over two lines", "  and three."));
    const r = settleChangelog({ text, change, base: addedEntries(adds("- Base fix", "  over two lines.")) });
    expect((r as { text: string }).text).toBe(doc("## 0.9.0", "", "### Bugs", "", "- Base fix", "  over two lines.", "- Change fix", "  over two lines", "  and three.", "", "## 0.8.0", "", "- Old."));
  });

  it("after a release on the base, a clean rebase's entry under the released version moves into the current first section (same subsection)", () => {
    // The base released 0.9.0 and opened 0.10.0; the change's entry, added under 0.9.0's Bugs, stayed there.
    const text = doc(...HEAD, "## 0.10.0", "", "### Features", "", "- New feature.", "", "### Bugs", "", "- Newer fix.", "", "## 0.9.0", "", "### Bugs", "", "- Released fix.", "- Change fix.", "", "## 0.8.0", "", "- Old.");
    const change = addedEntries(adds("- Change fix."));
    expect(checkChangelog({ text, change })).toMatchObject({ ok: false, problems: [expect.stringContaining("is under ## 0.9.0, a released section, not the current ## 0.10.0")] });
    const r = settleChangelog({ text, change });
    expect(r.kind).toBe("merged");
    const out = (r as { text: string; notes: string[] }).text;
    expect(out).toBe(doc(...HEAD, "## 0.10.0", "", "### Features", "", "- New feature.", "", "### Bugs", "", "- Newer fix.", "- Change fix.", "", "## 0.9.0", "", "### Bugs", "", "- Released fix.", "", "## 0.8.0", "", "- Old."));
    expect((r as { notes: string[] }).notes[0]).toContain("moved");
    expect(checkChangelog({ text: out, change })).toMatchObject({ ok: true });
    // A released section with a subsection the new one lacks: created in the current first section.
    const fresh = doc("## 0.10.0", "", "## 0.9.0", "", "### Bugs", "", "- Change fix.", "", "## 0.8.0");
    const created = settleChangelog({ text: fresh, change });
    expect((created as { text: string }).text).toBe(doc("## 0.10.0", "", "### Bugs", "", "- Change fix.", "", "## 0.9.0", "", "### Bugs", "", "## 0.8.0"));
  });

  it("never moves the base's own entry that only shares a first line with the change's: the change's is inserted, the base's stays", () => {
    // Both sides added "- Fix widget" with different continuations, and the base opened 2.0: git conflicts only the continuations.
    const text = doc("## 2.0", "", "## 1.0", "", "- Existing.", "- Fix widget", conflict(["  for base."], ["  for change."]));
    const change = addedEntries(adds("- Fix widget", "  for change."));
    const r = settleChangelog({ text, change, base: addedEntries("@@ -1,0 +1,2 @@\n+## 2.0\n+\n@@ -3,0 +5,2 @@\n+- Fix widget\n+  for base.\n") });
    expect(r).toMatchObject({ kind: "merged", text: doc("## 2.0", "", "- Fix widget", "  for change.", "", "## 1.0", "", "- Existing.", "- Fix widget", "  for base.") });
  });

  it("is unchanged when the entry already sits in the first section", () => {
    const text = doc("## 0.9.0", "", "- Change fix.", "", "## 0.8.0");
    expect(settleChangelog({ text, change: addedEntries(adds("- Change fix.")) })).toMatchObject({ kind: "unchanged" });
  });
});

describe("settleChangelog and checkChangelog agree", () => {
  it("an entry both sides added at different places, which a clean text merge doubled, is kept once and passes", () => {
    const text = doc("## 0.9.0", "", "- Shared.", "- Existing.", "- Shared.");
    const change = addedEntries(adds("- Shared."));
    const r = settleChangelog({ text, change, base: change });
    expect(r).toMatchObject({ kind: "merged", text: doc("## 0.9.0", "", "- Shared.", "- Existing.") });
    expect(checkChangelog({ text: (r as { text: string }).text, change, base: change, baseline: text })).toMatchObject({ ok: true });
  });

  it("a conflicted changelog whose change diff reads as adding nothing is not merged (its entries would be lost)", () => {
    const text = doc("## 0.9.0", "", conflict(["- B."], ["- C."]));
    expect(settleChangelog({ text, change: addedEntries("+- C.\n") })).toMatchObject({ kind: "not-applicable", reason: expect.stringContaining("adds no entry") });
  });
});

describe("checkChangelog", () => {
  it("fails on a duplicated or dropped entry, and on conflict markers", () => {
    const change = addedEntries(adds("- C."));
    const base = addedEntries(adds("- B."));
    const baseline = doc("## 0.9.0", "", conflict(["- B."], ["- C."]));
    expect(checkChangelog({ text: doc("## 0.9.0", "", "- C.", "- C.", "- B."), change, base, baseline })).toMatchObject({ ok: false, problems: [expect.stringContaining("appears 2 times")] });
    expect(checkChangelog({ text: doc("## 0.9.0", "", "- C."), change, base, baseline })).toMatchObject({ ok: false, problems: [expect.stringContaining("the base's entry \"- B.\" was dropped")] });
    expect(checkChangelog({ text: baseline, change, base, baseline })).toMatchObject({ ok: false, problems: ["it still holds conflict markers"] });
    expect(checkChangelog({ text: doc("## 0.9.0", "", "- B.", "- C."), change, base, baseline })).toMatchObject({ ok: true });
  });
});

describe("changelogStep", () => {
  let seq = 0;
  const file = (bytes: string, digest: string): EvidenceRecord => ({ ref: `f${++seq}`, kind: "file", candidateDigest: digest, payload: { path: "CHANGES.md", bytes } });
  const wrote = (text: string, exitCode = 0): EvidenceRecord => ({ ref: `w${++seq}`, kind: "command", payload: { command: { id: CHANGELOG_WRITE_COMMAND, argv: changelogWriteCommand("CHANGES.md", text).argv, exitCode, stdoutTail: "", stderrTail: exitCode === 0 ? "" : "base64: invalid input" } } });

  it("observes, writes the merge, observes again and checks", () => {
    const left = doc("## 0.9.0", "", conflict(["- B."], ["- C."]), "", "## 0.8.0");
    const args = { path: "CHANGES.md", digest: "d1", change: adds("- C."), base: adds("- B."), conflicted: true };
    expect(changelogStep({ ...args, since: [] }).kind).toBe("observe");
    const step = changelogStep({ ...args, since: [file(left, "d1")] });
    expect(step.kind).toBe("write");
    const command = (step as { command: { argv: string[] } }).command;
    const merged = doc("## 0.9.0", "", "- B.", "- C.", "", "## 0.8.0");
    expect(Buffer.from(command.argv.slice(5).join(""), "base64").toString("utf8")).toBe(merged);
    const since = [file(left, "d1"), wrote(merged)];
    expect(changelogStep({ ...args, digest: "d2", since }).kind).toBe("observe");
    expect(changelogStep({ ...args, digest: "d2", since: [...since, file(merged, "d2")] })).toMatchObject({ kind: "settled", wrote: true });
    expect(changelogStep({ ...args, digest: "d2", since: [file(left, "d1"), wrote(merged, 1)] })).toMatchObject({ kind: "failed", reason: expect.stringContaining("could not be written") });
  });

  it("hands a merge that does not apply back, and after a resolver only checks", () => {
    const left = doc("## 0.9.0", "", conflict(["- A (base)."], ["- A (change)."]));
    const args = { path: "CHANGES.md", change: "@@ -3 +3 @@\n-- A.\n+- A (change).\n", base: "@@ -3 +3 @@\n-- A.\n+- A (base).\n", conflicted: true };
    expect(changelogStep({ ...args, digest: "d1", since: [file(left, "d1")] })).toMatchObject({ kind: "not-applicable" });
    const resolved = doc("## 0.9.0", "", "- A (base and change).");
    expect(changelogStep({ ...args, resolved: true, digest: "d2", since: [file(left, "d1"), file(resolved, "d2")] })).toMatchObject({ kind: "failed", reason: expect.stringContaining("not in the current ## 0.9.0") });
  });

  it("settles a clean integration whose entry is in place without a write", () => {
    const left = doc("## 0.9.0", "", "- B.", "- C.");
    expect(changelogStep({ path: "CHANGES.md", digest: "d1", change: adds("- C."), conflicted: false, since: [file(left, "d1")] })).toMatchObject({ kind: "settled", wrote: false });
    expect(changelogStep({ path: "CHANGES.md", digest: "d1", change: "", conflicted: false, since: [] })).toMatchObject({ kind: "settled" });
  });
});
