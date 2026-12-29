// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ProfileError, createGraph, parseProfile } from "../src/index.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const shipped = JSON.parse(readFileSync(path.join(root, "profiles", "default.json"), "utf8")) as Record<string, unknown>;

describe("the shipped default profile", () => {
  it("parses to the design's values and is report-only", () => {
    const p = parseProfile(shipped);
    expect(p).toEqual({
      name: "hub-janitor",
      apply: false,
      docker: { minAgeHours: 24 },
      health: { minFreeDiskGiB: 10 },
      limits: { maxRemovalsPerRun: 50 },
      history: { archiveSucceededAfterDays: 14, archiveCanceledAfterDays: 14, archiveFailedAfterDays: 30, archiveRehearsalsAfterDays: 1, archiveJanitorRunsAfterDays: 7, purgeAfterDays: 90, maxArchivesPerRun: 500, highWaterSubmissions: 2000, maxPurgesPerRun: 500, purgePreviewLimit: 1000 },
    });
    expect(shipped["loop"]).toEqual({});
  });

  it("describes the graph", () => {
    expect(createGraph().describe(shipped).graphId).toBe("hub-janitor");
  });
});

describe("parseProfile", () => {
  it("ships no byte cap in the default profile", () => {
    expect(JSON.stringify(shipped)).not.toMatch(/maxBytes/);
  });

  it("fills every default from a name alone", () => {
    const p = parseProfile({ name: "x" });
    expect(p.apply).toBe(false);
    expect(p.history.purgeAfterDays).toBe(90);
    expect(p.limits).toEqual({ maxRemovalsPerRun: 50 });
    // A profile written before these settings keeps its one batch, and archives nothing before its age.
    expect(p.history.maxArchivesPerRun).toBe(50);
    expect(p.history).not.toHaveProperty("highWaterSubmissions");
  });

  const refused: [string, unknown, RegExp][] = [
    ["no config at all", undefined, /names no profile/],
    ["not an object", [], /JSON object/],
    ["no name", {}, /name is required/],
    ["an empty name", { name: " " }, /name is required/],
    ["an unknown top-level key", { name: "x", aply: true }, /aply is not a setting/],
    ["an unknown nested key", { name: "x", docker: { minAge: 5 } }, /docker\.minAge is not a setting/],
    ["apply that is not a boolean", { name: "x", apply: "yes" }, /apply must be true or false/],
    ["a non-object section", { name: "x", history: 5 }, /history must be an object/],
    ["a zero age", { name: "x", history: { archiveSucceededAfterDays: 0 } }, /archiveSucceededAfterDays must be a whole number from 1/],
    ["a fractional age", { name: "x", history: { archiveFailedAfterDays: 1.5 } }, /whole number/],
    ["a negative age", { name: "x", docker: { minAgeHours: -1 } }, /docker\.minAgeHours/],
    ["an age as text", { name: "x", history: { archiveCanceledAfterDays: "14" } }, /whole number/],
    ["more archives per run than the job budget covers", { name: "x", history: { maxArchivesPerRun: 1001 } }, /maxArchivesPerRun must be a whole number from 1 to 1000/],
    ["a high-water mark of zero", { name: "x", history: { highWaterSubmissions: 0 } }, /highWaterSubmissions must be a whole number from 1 to 10000/],
    ["more than 500 purges per run", { name: "x", history: { maxPurgesPerRun: 501 } }, /maxPurgesPerRun must be a whole number from 1 to 500/],
    ["more removals per run than the executor takes", { name: "x", limits: { maxRemovalsPerRun: 51 } }, /maxRemovalsPerRun must be a whole number from 1 to 50/],
    ["a zero cap", { name: "x", limits: { maxRemovalsPerRun: 0 } }, /maxRemovalsPerRun/],
    ["a purge that is not after the archive", { name: "x", history: { purgeAfterDays: 14 } }, /purgeAfterDays \(14\) must be greater than history\.archiveSucceededAfterDays \(14\)/],
    ["a purge before the failed-run archive", { name: "x", history: { purgeAfterDays: 30 } }, /greater than history\.archiveFailedAfterDays \(30\)/],
    ["a byte cap, which nothing enforces", { name: "x", limits: { maxBytesPerRun: "20g" } }, /limits\.maxBytesPerRun is not supported: nothing enforces a byte cap; use history\.maxPurgesPerRun/],
    ["a malformed byte cap, refused the same way", { name: "x", limits: { maxBytesPerRun: "lots" } }, /limits\.maxBytesPerRun is not supported/],
    ["a non-positive disk floor", { name: "x", health: { minFreeDiskGiB: 0 } }, /minFreeDiskGiB must be a positive number/],
    ["a preview limit of zero", { name: "x", history: { purgePreviewLimit: 0 } }, /purgePreviewLimit must be a whole number from 1 to 1000/],
    ["a preview limit over 1,000", { name: "x", history: { purgePreviewLimit: 1001 } }, /purgePreviewLimit must be a whole number from 1 to 1000/],
    ["a fractional preview limit", { name: "x", history: { purgePreviewLimit: 2.5 } }, /whole number/],
    ["a preview limit below the purge cap", { name: "x", history: { maxPurgesPerRun: 20, purgePreviewLimit: 19 } }, /purgePreviewLimit \(19\) must be at least history\.maxPurgesPerRun \(20\)/],
    ["a loop section with settings", { name: "x", loop: { every: "1d" } }, /loop must be empty/],
  ];
  for (const [name, config, message] of refused) {
    it(`refuses ${name}`, () => {
      expect(() => parseProfile(config)).toThrow(ProfileError);
      expect(() => parseProfile(config)).toThrow(message);
    });
  }

  it("takes a preview limit from the purge cap to 1,000, defaulting to 200 or twice a larger cap", () => {
    expect(parseProfile({ name: "x" }).history.purgePreviewLimit).toBe(200);
    expect(parseProfile({ name: "x", history: { maxPurgesPerRun: 100 } }).history.purgePreviewLimit).toBe(200);
    expect(parseProfile({ name: "x", history: { maxPurgesPerRun: 300 } }).history.purgePreviewLimit).toBe(600);
    expect(parseProfile({ name: "x", history: { purgePreviewLimit: 1000 } }).history).toMatchObject({ maxPurgesPerRun: 20, purgePreviewLimit: 1000 });
    expect(parseProfile({ name: "x", history: { maxPurgesPerRun: 5, purgePreviewLimit: 5 } }).history.purgePreviewLimit).toBe(5);
  });

  it("lets a purge wait exactly one day past the longest archive age", () => {
    expect(parseProfile({ name: "x", history: { purgeAfterDays: 31 } }).history.purgeAfterDays).toBe(31);
  });

  it("is refused by describe, so a task with a bad profile is refused at intake with the message", () => {
    expect(() => createGraph().describe({ name: "x", apply: 1 })).toThrow(/apply must be true or false/);
    expect(() => createGraph().describe(undefined)).toThrow(/names no profile/);
  });
});
