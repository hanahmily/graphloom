// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import os from "node:os";
import { describe, expect, it } from "vitest";
import type { HubHealth, HubSubmission } from "@graphloom/sdk";
import { formatHubStatus } from "../src/hub-cli.js";
import { diskChecks, storageCheck } from "../src/hub-disk.js";
import type { HubServiceConfig } from "../src/hub-config.js";

const GIB = 1024 ** 3;
const config = (minFreeDiskGiB: number) => ({ directory: "/hub/state", minFreeDiskGiB }) as HubServiceConfig;
const held = {
  id: "s-1", runId: "r-1", state: "queued", input: { repoPath: "/repos/x" }, blocker: "free disk on /hub/state is 2.5 GiB, below minFreeDiskGiB 10",
  diskHold: { path: "/hub/state", freeGiB: 2.5, minFreeGiB: 10, since: "2026-12-24T00:00:00.000Z" },
} as unknown as HubSubmission;

describe("hub doctor and hub status on a low disk (docs/design-run-hub.md §6.4)", () => {
  it("doctor warns for each low volume with the fix, and passes when every volume has the space", async () => {
    const low = await diskChecks(config(10), [held], async (dir) => (dir === "/hub/state" ? 2.5 : 80) * GIB);
    expect(low).toEqual([expect.objectContaining({ name: "hub free disk", status: "warn", detail: expect.stringContaining("free disk on /hub/state is 2.5 GiB, below minFreeDiskGiB 10") })]);
    expect(low[0]!.detail).toContain("1 launch is held");
    expect(low[0]!.fix).toContain("minFreeDiskGiB");
    const seen: string[] = [];
    const ok = await diskChecks(config(10), [held], async (dir) => { seen.push(dir); return 80 * GIB; });
    expect(ok).toEqual([expect.objectContaining({ status: "pass", detail: expect.stringContaining("at least 10 GiB free") })]);
    expect(seen).toEqual(expect.arrayContaining(["/hub/state", os.tmpdir(), "/repos/x"]));
  });

  it("doctor says the gate is off at 0", async () => {
    expect(await diskChecks(config(0), [], async () => 0)).toEqual([expect.objectContaining({ status: "pass", detail: expect.stringContaining("gate is off") })]);
  });

  it("status lists each launch held for disk with its reason", () => {
    const health = { hubId: "h", maxConcurrentRuns: 2, occupiedSlots: 0, submissions: [held, { ...held, id: "s-2", state: "running" }], counts: { queued: 1, running: 1 } } as unknown as HubHealth;
    const text = formatHubStatus(health, "/sock");
    expect(text).toContain("Held for disk: s-1 r-1: free disk on /hub/state is 2.5 GiB, below minFreeDiskGiB 10 (since 2026-12-24T00:00:00.000Z)");
    expect(text).not.toContain("s-2 r-1");
  });
});

describe("hub doctor and hub status on the hub's storage (docs/design-run-hub.md §4.4)", () => {
  const use = (usedPercent: number, room: number, olderReaders?: number) => ({ reservedBytes: 1, limitBytes: 2, usedPercent, room, live: 12, finished: 2310, archived: 40, archivedBytes: 1, ...(olderReaders !== undefined ? { olderReaders } : {}) });
  it("doctor passes below the mark, warns from it, and fails once a new submission is refused", () => {
    expect(storageCheck(use(79, 150))).toEqual({ section: "host", name: "hub storage", status: "pass", detail: "storage 79% full (2,310 finished and 12 live submissions retained, 40 archived; room for 150 more)" });
    expect(storageCheck(use(80, 140))).toMatchObject({ status: "warn", fix: expect.stringContaining("graphloom hub archive <submission>") });
    expect(storageCheck(use(100, 0))).toMatchObject({ status: "fail", detail: expect.stringContaining("new submissions are refused") });
  });

  it("status shows the figure, the command from the mark on, and why an older GraphLoom's runs hold the hub back", () => {
    const status = (storage: HubHealth["storage"]) => formatHubStatus({ hubId: "h", maxConcurrentRuns: 2, occupiedSlots: 0, submissions: [], counts: {}, ...(storage !== undefined ? { storage } : {}) }, "/sock");
    expect(status(use(43, 400))).toContain("\nStorage 43% full (2,310 finished and 12 live submissions retained, 40 archived; room for 400 more)");
    expect(status(use(43, 400))).not.toContain("hub archive");
    expect(status(use(84, 100, 2))).toMatch(/Storage 84% full .*2 live submissions belong to an older GraphLoom.*hub resume <submission> --upgrade.*graphloom hub archive <submission>/);
    expect(status(undefined)).not.toContain("torage");
  });
});
