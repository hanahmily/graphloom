// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadReplayFixture, replayFixtureFiles } from "./fixture.js";
import { createSanitizer } from "./sanitize.js";

/**
 * Every committed replay fixture is scanned for private text left behind (docs/design-typescript-core.md §11.2): emails,
 * tokens, a real home or mounted-drive path, and the strings the export replaced (`fixtures/replay/denylist.json`, public
 * values only; GRAPHLOOM_REPLAY_DENYLIST names one more file, a JSON array, for a fixture of a private run).
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../fixtures/replay");

const denylist = (): string[] => {
  const committed = (JSON.parse(readFileSync(path.join(ROOT, "denylist.json"), "utf8")) as { strings: string[] }).strings;
  const extra = process.env.GRAPHLOOM_REPLAY_DENYLIST;
  return [...committed, ...(extra !== undefined && existsSync(extra) ? (JSON.parse(readFileSync(extra, "utf8")) as string[]) : [])];
};

const files = replayFixtureFiles(ROOT);

describe("committed replay fixtures carry no private text", () => {
  it("has fixtures to scan (a missing directory must not pass silently)", () => {
    expect(files.length).toBeGreaterThan(0);
  });

  for (const file of files) {
    const name = path.basename(path.dirname(file));
    const text = readFileSync(file, "utf8");

    it(`${name}: no email, token or real home path`, () => {
      expect(text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g)?.filter((m) => m !== "user@example.invalid") ?? []).toEqual([]);
      expect(text.match(/\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_\w{20,}|\bsk-[A-Za-z0-9_-]{20,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\bAKIA[0-9A-Z]{16}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/g) ?? []).toEqual([]);
      expect(text.match(/\/home\/(?!user\b)[^/\s"']+|\/Users\/(?!user\b)[^/\s"']+|\/mnt\/[a-z]\/|[A-Za-z]:\\\\Users\\\\(?!user\b)\w+/g) ?? []).toEqual([]);
    });

    it(`${name}: none of the strings the export replaced`, () => {
      const found = denylist().filter((s) => text.includes(s));
      expect(found).toEqual([]);
    });

    it(`${name}: the neutralizer would change nothing (what it redacts is redacted, its patterns no longer match)`, () => {
      const fixture = loadReplayFixture(file);
      const redacted = new Set(fixture.source.redactedKeys);
      const sanitizer = createSanitizer({ replace: fixture.source.renamedTo.map((to): [string, string] => [to, to]), redactKeys: [...redacted], keepKeys: ["body", "bodyText", "title", "request", "comment", "commentBody", "message_body"].filter((k) => !redacted.has(k)) });
      expect(sanitizer.value(fixture)).toEqual(fixture);
    });

    it(`${name}: no live run or machine identifier survives in the source record`, () => {
      const fixture = loadReplayFixture(file);
      expect(fixture.source).not.toHaveProperty("runDir");
      expect(fixture.state.runId).toBe("replay-run");
    });
  }
});
