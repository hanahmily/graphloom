// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * `run-inventory` against a REAL hub (serveHub with a synthetic driver), not the package's fake: the
 * oldest unpurged archived entries come back even though purge-marked entries stay in the hub's
 * archived list and the hub applies `limit` to the newest acceptances.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HubPurgeReport, HubSubmission } from "@graphloom/sdk";
import { HUB_SOCKET_ENV } from "@graphloom/executor-hub-maintenance";
import { executors } from "@graphloom/executor-hub-maintenance/executors";
import { hubRequest } from "../src/hub-client.js";
import { socketEnvironment } from "./hub-test-env.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  while (cleanups.length) await cleanups.pop()!();
});

const inventory = executors.find((executor) => executor.id === "graphloom.hub-maintenance/run-inventory")!;
const ctx = { runId: "r", operationId: "op", generation: 1, worktreePath: "/nonexistent", artifactDir: "/nonexistent" };

type Result = { status: string; evidence: Array<{ payload: { hubMaintenance: Record<string, any> } }> };
const call = (input: unknown): Promise<Result> => (inventory.execute as (input: unknown, context: typeof ctx) => Promise<unknown>)(input, ctx) as Promise<Result>;

describe("run-inventory against a real hub", () => {
  it("returns the oldest unpurged archived entries, skipping purge-marked ones, and says whether the hub's window was complete", async () => {
    const { socket } = await socketEnvironment(cleanups, 0);
    vi.stubEnv(HUB_SOCKET_ENV, socket);
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) {
      const item = await hubRequest<HubSubmission>("POST", "/v1/submissions", { taskPath: `/tasks/${i}.yaml`, key: `k${i}` }, socket);
      await hubRequest("POST", `/v1/submissions/${item.id}/cancel`, {}, socket);
      ids.push(item.id);
    }
    // The six oldest are archived; the two newest stay live (canceled, drained).
    for (const id of ids.slice(0, 6)) await hubRequest("POST", `/v1/submissions/${id}/archive`, {}, socket);
    // The two oldest archived entries are purge-marked: the hub keeps them in the archived list.
    for (const id of ids.slice(0, 2)) expect(await hubRequest<HubPurgeReport>("POST", `/v1/submissions/${id}/purge`, {}, socket)).toMatchObject({ id, purgedAt: expect.any(String) });
    const listed = await hubRequest<{ archived: Array<{ id: string; purgedAt?: string }> }>("GET", "/v1/submissions?archived=true&limit=10000", undefined, socket);
    expect(listed.archived.filter((entry) => entry.purgedAt !== undefined).map((entry) => entry.id).sort()).toEqual(ids.slice(0, 2).sort());

    const before = new Date(Date.now() + 60_000).toISOString();
    const archived = await call({ scope: "archived", before, limit: 3 });
    expect(archived.status).toBe("ok");
    const out = archived.evidence[0]!.payload.hubMaintenance;
    expect(out["entries"].map((entry: any) => entry.id)).toEqual(ids.slice(2, 5));
    expect(out["entries"].every((entry: any) => entry.purgedAt === undefined && entry.state === "canceled")).toBe(true);
    // Four unpurged archived entries match; three are returned (limit), and the hub's window held every row it matched.
    expect(out["counts"]).toEqual({ matched: 4, returned: 3 });
    expect(out["truncated"]).toMatchObject({ reasons: ["limit"] });
    expect(out["windowComplete"]).toBe(true);

    const liveOut = (await call({ scope: "live", before })).evidence[0]!.payload.hubMaintenance;
    expect(liveOut["entries"].map((entry: any) => entry.id)).toEqual(ids.slice(6));
    expect(liveOut["entries"][0]).toMatchObject({ state: "canceled", rehearsal: false, drained: true });

    // Nothing is eligible before the oldest submission was ever updated.
    const none = (await call({ scope: "live", before: "2000-01-01T00:00:00Z" })).evidence[0]!.payload.hubMaintenance;
    expect(none["entries"]).toEqual([]);
    expect(none["counts"]).toEqual({ matched: 0, returned: 0 });
  });
});
