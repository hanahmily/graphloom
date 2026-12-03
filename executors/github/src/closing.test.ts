// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { closingReferences, MAX_CLOSING_REFERENCES } from "./closing.js";

describe("closingReferences", () => {
  it("reads every closing keyword, in any case, with or without a colon", () => {
    for (const keyword of ["close", "closes", "closed", "fix", "fixes", "fixed", "resolve", "resolves", "resolved", "CLOSES", "Fixes"]) {
      expect(closingReferences(`${keyword} #40`, "acme/app")).toEqual(["acme/app#40"]);
      expect(closingReferences(`${keyword}: #40`, "acme/app")).toEqual(["acme/app#40"]);
    }
  });

  it("resolves a bare #N against the pull request's repository and keeps owner/repo#N and issue URLs as written", () => {
    expect(closingReferences("Fixes Acme/App#40", "other/repo")).toEqual(["acme/app#40"]);
    expect(closingReferences("Resolves https://github.com/acme/app/issues/40.", "other/repo")).toEqual(["acme/app#40"]);
    expect(closingReferences("Closes #40", "Other/Repo")).toEqual(["other/repo#40"]);
    // A pull request of unknown repository: a bare #N names no issue that can be told.
    expect(closingReferences("Fixes #40; fixes tracker/issues#41", undefined)).toEqual(["tracker/issues#41"]);
    // An issue URL closes only on the pull request's own GitHub host: another tracker's issue is not this one.
    expect(closingReferences("Fixes https://gitlab.com/acme/app/issues/40", "acme/app")).toEqual([]);
    expect(closingReferences("Fixes https://ghe.example.com/acme/app/issues/40", "acme/app", "ghe.example.com")).toEqual(["acme/app#40"]);
    expect(closingReferences("Fixes https://github.com/acme/app/issues/40", "acme/app", "ghe.example.com")).toEqual([]);
  });

  it("closes nothing on a mention, a keyword inside a word, or a reference without its own keyword", () => {
    expect(closingReferences("Follow-ups split off during review: #40, acme/app#41", "acme/app")).toEqual([]);
    expect(closingReferences("prefixes #40; hotfix #41; unfixed #42; fixture #43", "acme/app")).toEqual([]);
    expect(closingReferences("Fixes #40, #41 and fixes #42", "acme/app")).toEqual(["acme/app#40", "acme/app#42"]);
    expect(closingReferences("fixes #40abc", "acme/app")).toEqual([]);
    expect(closingReferences("see https://github.com/acme/app/pull/40", "acme/app")).toEqual([]);
  });

  it("deduplicates and bounds what it reports", () => {
    expect(closingReferences("fixes #1\nFixes #1", "a/b")).toEqual(["a/b#1"]);
    const many = Array.from({ length: 80 }, (_, i) => `fixes #${i + 1}`).join("\n");
    expect(closingReferences(many, "a/b")).toHaveLength(MAX_CLOSING_REFERENCES);
  });
});
