// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import type { HubStatus } from "@graphloom/sdk";
import { HubEvents } from "../src/hub-events.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function directory(): Promise<string> { const root = await mkdtemp(path.join(os.tmpdir(), "hub-events-")); roots.push(root); return root; }
const status = (limit = 3): HubStatus => ({ hubId: "hub-events-test", maxConcurrentRuns: limit, occupiedSlots: 0, submissions: [] });

it("persists a stable cursor, excludes polling noise, and replays only later changes after restart", async () => {
  const root = await directory(); const events = await HubEvents.open(root, status().hubId);
  await events.capture(status()); const cursor = events.read().cursor;
  await Promise.all(Array.from({ length: 10 }, () => events.capture(status())));
  expect(events.read(cursor)).toEqual({ cursor, gap: false, events: [] });
  await events.capture(status(1));
  const restored = await HubEvents.open(root, status().hubId);
  const page = restored.read(cursor);
  expect(page.gap).toBe(false); expect(page.events).toHaveLength(1);
  expect(page.events[0]?.message).toContain("0/1");
  expect(page.events[0]?.sequence).toBe(cursor + 1);
});

it("bounds retained events and explicitly reports expired or future cursors", async () => {
  const root = await directory(); const events = await HubEvents.open(root, status().hubId);
  for (let index = 0; index < 515; index++) await events.capture(status(index % 2));
  const stored = JSON.parse(await readFile(path.join(root, "events.json"), "utf8")) as { events: unknown[] };
  expect(stored.events).toHaveLength(512);
  expect(events.read(0)).toMatchObject({ gap: true, events: [] });
  expect(events.read(events.read().cursor + 1)).toMatchObject({ gap: true, events: [] });
  expect(events.read(events.read().cursor - 1).events).toHaveLength(1);
});

it("volatile monitoring resumes with an explicit history gap after durable history is unavailable", async () => {
  const events = HubEvents.volatile(status().hubId);
  await events.capture(status());
  expect(events.read(123)).toMatchObject({ gap: true, events: [] });
  const cursor = events.read().cursor;
  await events.capture(status(4));
  expect(events.read(cursor)).toMatchObject({ gap: false, events: [expect.objectContaining({ kind: "capacity" })] });
});

it("raises one attention event when a launch is held for low disk, not one per poll, and none when it starts", async () => {
  const events = await HubEvents.open(await directory(), status().hubId);
  const item = (over: Record<string, unknown>) => ({
    id: "s-disk", runId: "r-disk", hubId: "h", acceptedAt: "2026-12-24T00:00:00.000Z", updatedAt: "2026-12-24T00:00:00.000Z", requestDigest: "a".repeat(64), contentDigest: "b".repeat(64),
    input: { repoPath: "/repos/x" }, desiredAction: "execute", state: "queued", queueSequence: 1, generation: 0, automaticResumes: 0, failureRepeats: 0, progressRevision: 0, journalBytes: 0,
    retry: {}, ...over,
  }) as unknown as HubStatus["submissions"][number];
  const held = (freeGiB: number, blocker: string) => ({ ...status(), submissions: [item({ blocker, diskHold: { path: "/repos/x", freeGiB, minFreeGiB: 10, since: "2026-12-24T00:00:01.000Z" } })] });
  await events.capture({ ...status(), submissions: [item({})] });
  const start = events.read().cursor;
  await events.capture(held(3.2, "free disk on /repos/x is 3.2 GiB, below minFreeDiskGiB 10"));
  const raised = events.read(start).events;
  expect(raised).toEqual([expect.objectContaining({ type: "submission.disk-low", severity: "attention", submissionId: "s-disk", message: expect.stringContaining("3.2 GiB, below minFreeDiskGiB 10"), next: expect.arrayContaining(["graphloom hub status", "graphloom hub doctor"]) })]);
  // The hold persists, polls go on, free space moves by a GiB: the same hold raises no second attention event.
  const cursor = events.read().cursor;
  await events.capture(held(3.2, "free disk on /repos/x is 3.2 GiB, below minFreeDiskGiB 10"));
  await events.capture(held(5.4, "free disk on /repos/x is 5.4 GiB, below minFreeDiskGiB 10"));
  expect(events.read(cursor).events.filter((event) => event.type === "submission.disk-low")).toEqual([]);
  // It starts when space is back.
  await events.capture({ ...status(), submissions: [item({ state: "running" })] });
  expect(events.read(cursor).events.filter((event) => event.severity === "attention")).toEqual([]);
});
