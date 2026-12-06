// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/** A small issue-fix profile for a Go repository, and the profile set pr-maintain reads it from. */
export function fixProfile(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "widget",
    project: "acme/widget",
    issues: { owner: "acme", repo: "widget" },
    environment: { checks: [{ id: "ocr", argv: ["sh", "-c", "echo /bin/true"] }, { id: "git", argv: ["git", "--version"] }] },
    regression: {
      runners: [
        { runner: "go-test", names: "^TestIT", wrapper: ["sh", "-c", "WIDGET_SERVICE=up \"$@\"", "it"], convention: "Integration tests start with TestIT." },
        { runner: "go-test" },
      ],
    },
    commands: [
      { id: "vet", argv: ["go", "vet", "./..."], requirement: "builds", tier: "cheap" },
      { id: "test", argv: ["go", "test", "./..."], requirement: "builds" },
      { id: "e2e", argv: ["sh", "-c", "echo e2e"], requirement: "final-checks", tier: "final" },
    ],
    testPaths: { suffixes: ["_test.go"] },
    protectedPaths: [],
    planning: { reach: "Every caller." },
    implementation: { conventions: "Go." },
    review: { language: "Go", testFiles: "Go test files", rules: [] },
    pullRequest: { checklist: [], footer: [] },
    ...overrides,
  };
}

export function profileSet(maintain?: Record<string, unknown>, fix: Record<string, unknown> = fixProfile()): Record<string, unknown> {
  return { graphs: { "issue-fix": fix, ...(maintain !== undefined ? { "pr-maintain": maintain } : {}) } };
}
