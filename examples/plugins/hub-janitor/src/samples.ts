// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Sample worlds and the payloads the read and write executors report for them, in the executors' own shapes
 * (executors/hub-maintenance/src/executors.ts). The rehearsal scenarios, the qualification cases and the tests
 * are built from these, so a world is described once. Nothing here reads a clock or a host.
 */
import type { EvidenceRecord } from "@graphloom/sdk";
import { EXECUTOR_PREFIX, GIB, HOUSEKEEPING_STAGE, type WriteOperation } from "./constants.js";
import { inspectState, type CandidateCategory, type Payload, type RunState, type State } from "./observations.js";
import { plan as makePlan, planRecords, type Plan } from "./plan.js";
import { applyRecord, buildReport } from "./report.js";
import { parseProfile, type Profile } from "./profile.js";
import { batchesOf, OUTCOMES, parseWrite, type Batch, type WriteResult } from "./writes.js";
import { RUN_STATES, parseObservations } from "./observations.js";

export const OBSERVED_AT = "2026-11-30T03:00:00.000Z";
export const DEFAULT_PROFILE: Profile = parseProfile({ name: "hub-janitor", apply: false });

export interface LiveEntry { id: string; runId: string; state: State; updatedAt: string; graph?: string; rehearsal?: boolean }
export interface ArchivedEntry { id: string; runId: string; state: State; archivedAt: string; graph?: string; rehearsal?: boolean; /** The hub's archive index dropped it. */ unindexed?: true }
export interface ContainerSpec { id: string; run: string; createdAt: string; state: string; name?: string }

export interface World {
  observedAt?: string;
  hub?: { reachable: boolean; problem?: string; counts?: Record<string, number>; warnings?: string[] };
  docker?: { up: boolean; problem?: string; containers?: ContainerSpec[] };
  freeGiB?: number;
  diskProblem?: string;
  /** What `disk-usage` measured of the run files; absent: 120 directories, 3 GiB, all measured. */
  runFiles?: Payload;
  /** Entries by inventory category; absent means none. */
  inventories?: Partial<Record<CandidateCategory, (LiveEntry | ArchivedEntry)[]>>;
  /** Categories whose hub window was not complete. */
  incompleteWindows?: CandidateCategory[];
  /** Categories the executor cut (what matched is more than what is listed). */
  cut?: Partial<Record<CandidateCategory, number>>;
  /** The inventories leave out what is not older than their `before`, as the hub's do; absent: they list it, and the plan must leave it out itself. */
  honourCutoff?: boolean;
  /** Most entries one inventory call lists (the executor cuts a list to what fits 16 KiB); absent: all of them. */
  pageSize?: number;
  /** A hub that ignores the cursor: every further page of the purge candidates is the first page again. */
  repeatFirstPage?: boolean;
  /** Purge candidates the hub remembers refusing when the run starts; absent: a hub that remembers none. */
  refusedBefore?: string[];
  /** What the hub's purge dry run says per submission id (absent: it would purge it, 4096 bytes). */
  previews?: Record<string, PreviewSpec>;
  /** The hub could not be relied on during the preview calls: nothing is answered, with this problem. */
  previewHubProblem?: string;
  /** What the hub says each run is, by run id (absent: unknown, not held by the hub). */
  runStates?: Record<string, RunState>;
  /** The hub could not be relied on during the run lookups: nothing is answered, with this problem. */
  lookupHubProblem?: string;
}

/** How the hub's purge dry run answers one id, in the executor's own words. */
export type PreviewSpec =
  | { outcome: "would-remove" | "already-purged"; bytes?: number }
  | { refused: string; status?: number }
  | { timedOut: true };

/** Some candidates in every category, a container to remove and two to leave. */
export const HAPPY_WORLD: World = {
  hub: { reachable: true, counts: { succeeded: 40, failed: 5, canceled: 2, running: 1 } },
  docker: {
    up: true,
    containers: [
      { id: "c0ffee01", name: "gl-run-succ-1-exec", run: "run-succ-1", createdAt: "2026-11-27 10:15:32 +0000 UTC", state: "exited" },
      { id: "c0ffee02", name: "gl-run-live-exec", run: "run-live-1", createdAt: "2026-11-27 11:00:00 +0000 UTC", state: "exited" },
      { id: "c0ffee03", name: "gl-run-succ-2-exec", run: "run-succ-2", createdAt: "2026-11-27 12:00:00 +0000 UTC", state: "running" },
      { id: "c0ffee04", name: "gl-run-old-1-exec", run: "run-old-1", createdAt: "2026-11-27 13:00:00 +0000 UTC", state: "exited" },
    ],
  },
  freeGiB: 120,
  inventories: {
    succeeded: [
      { id: "s-succ-1", runId: "run-succ-1", state: "succeeded", updatedAt: "2026-11-01T10:00:00.000Z", graph: "release" },
      { id: "s-succ-2", runId: "run-succ-2", state: "succeeded", updatedAt: "2026-11-10T08:30:00.000Z", graph: "pr-review" },
    ],
    canceled: [{ id: "s-can-1", runId: "run-can-1", state: "canceled", updatedAt: "2026-11-05T09:00:00.000Z", graph: "release" }],
    failed: [{ id: "s-fail-1", runId: "run-fail-1", state: "failed", updatedAt: "2026-10-15T12:00:00.000Z", graph: "release" }],
    rehearsal: [
      { id: "s-reh-1", runId: "run-reh-1", state: "succeeded", updatedAt: "2026-11-28T10:00:00.000Z", graph: "hello", rehearsal: true },
      { id: "s-reh-2", runId: "run-reh-2", state: "failed", updatedAt: "2026-11-27T10:00:00.000Z", graph: "release", rehearsal: true },
    ],
    janitor: [{ id: "s-jan-1", runId: "run-jan-1", state: "succeeded", updatedAt: "2026-11-20T03:05:00.000Z", graph: "hub-janitor" }],
    purge: [
      { id: "s-old-1", runId: "run-old-1", state: "succeeded", archivedAt: "2026-08-15T00:00:00.000Z", graph: "release" },
      { id: "s-old-2", runId: "run-old-2", state: "failed", archivedAt: "2026-08-20T00:00:00.000Z", graph: "release" },
      { id: "s-old-3", runId: "run-old-3", state: "succeeded", archivedAt: "2026-08-25T00:00:00.000Z", graph: "hello", rehearsal: true },
    ],
  },
  // The oldest two purge candidates the hub would purge; the third has a rehearsal's dirty worktree, which the hub refuses.
  previews: {
    "s-old-3": { refused: "cannot delete run run-old-3: its worktree has uncommitted changes (GREETING.txt); the janitor never forces", status: 409 },
  },
  runStates: { "run-succ-1": "live-terminal-drained", "run-succ-2": "live-terminal-drained", "run-live-1": "live-nonterminal", "run-old-1": "archived" },
};

/**
 * A backlog: 60 archived rehearsals older than every clean candidate, each refused by the hub (a rehearsal's worktree is
 * always dirty), and 30 clean candidates behind them; the hub lists 25 entries per call, so the janitor must page.
 */
export const BACKLOG_WORLD: World = (() => {
  const entry = (i: number): ArchivedEntry => ({ id: `s-bk-${String(i).padStart(3, "0")}`, runId: `run-bk-${i}`, state: "succeeded", archivedAt: new Date(Date.parse(OBSERVED_AT) - (300 - i) * 86_400_000).toISOString(), graph: i < 60 ? "hello" : "release", rehearsal: i < 60 });
  const entries = Array.from({ length: 90 }, (_, i) => entry(i));
  return {
    hub: { reachable: true, counts: { succeeded: 3 } }, docker: { up: true, containers: [] }, freeGiB: 120, pageSize: 25,
    inventories: { purge: entries },
    previews: Object.fromEntries(entries.slice(0, 60).map((e) => [e.id, { refused: `cannot delete run ${e.runId}: its worktree has uncommitted changes (GREETING.txt); the janitor never forces` }])),
  };
})();

/**
 * A hub over the high-water mark: 620 submissions retained, 100 succeeded runs past their 14 days and 60 younger ones, listed 60
 * to a call. With a mark of 500 and room for 500 archives the plan takes the 100 due ones and the 20 oldest of the younger, in three
 * batches; a profile without the mark takes only due ones.
 */
export const ARCHIVE_BACKLOG_WORLD: World = (() => {
  const entry = (i: number, ageHours: number): LiveEntry => ({ id: `s-${String(i).padStart(8, "0")}-1111-2222-3333-444455556666`, runId: `hub-${String(i).padStart(8, "0")}-1111-2222-3333-444455556666`, state: "succeeded", updatedAt: new Date(Date.parse(OBSERVED_AT) - ageHours * 3_600_000).toISOString(), graph: "release" });
  return {
    hub: { reachable: true, counts: { succeeded: 600, failed: 15, running: 5 } }, docker: { up: true, containers: [] }, freeGiB: 120, pageSize: 60, honourCutoff: true,
    inventories: { succeeded: [...Array.from({ length: 100 }, (_, i) => entry(i, 24 * 14 + 100 - i)), ...Array.from({ length: 60 }, (_, i) => entry(100 + i, 24 * 13 - i * 4))] },
  };
})();

/**
 * A purge backlog: 60 archived rehearsals older than every other candidate, which the hub refused before and refuses again, and 130
 * runs behind them it would purge, the oldest 10 of which its archive index has dropped; listed 60 to a call. With room for
 * 500 purges the plan takes the 130, in seven batches, before the refused ones are asked about again.
 */
export const PURGE_BACKLOG_WORLD: World = (() => {
  const entries = Array.from({ length: 190 }, (_, i): ArchivedEntry => {
    const id = `${String(i).padStart(8, "0")}-1111-2222-3333-444455556666`;
    return {
      id: `s-${id}`, runId: `hub-${id}`, archivedAt: new Date(Date.parse(OBSERVED_AT) - (100 * 24 - i) * 3_600_000).toISOString(),
      ...(i >= 60 && i < 70 ? { state: "unknown" as State, unindexed: true as const } : { state: "succeeded" as const, graph: i < 60 ? "hello" : "release", rehearsal: i < 60 }),
    };
  });
  return {
    hub: { reachable: true, counts: { succeeded: 3 } }, docker: { up: true, containers: [] }, freeGiB: 120, pageSize: 60, honourCutoff: true,
    runFiles: { ok: true, bytes: 12 * GIB, runs: 900, measured: 300, complete: false, worktrees: { count: 850, measured: 20, bytes: 2 * GIB } },
    inventories: { purge: entries }, refusedBefore: entries.slice(0, 60).map((e) => e.id),
    previews: Object.fromEntries(entries.slice(0, 60).map((e) => [e.id, { refused: `cannot delete run ${e.runId}: its worktree has uncommitted changes (GREETING.txt); the janitor never forces` }])),
  };
})();

/** Docker down, a hub window that hides older runs, a low disk, and a hub that warns. */
export const DEGRADED_WORLD: World = {
  hub: { reachable: true, counts: { succeeded: 9_300, failed: 400, running: 2 }, warnings: ["the hub's archive index is 90% full"] },
  docker: { up: false, problem: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock" },
  freeGiB: 3.5,
  inventories: {
    succeeded: [{ id: "s-succ-1", runId: "run-succ-1", state: "succeeded", updatedAt: "2026-11-01T10:00:00.000Z", graph: "release" }],
    purge: [{ id: "s-old-1", runId: "run-old-1", state: "succeeded", archivedAt: "2026-08-15T00:00:00.000Z", graph: "release" }],
  },
  incompleteWindows: ["succeeded", "canceled", "failed", "rehearsal", "janitor"],
  cut: { succeeded: 480 },
};

/** A hub that does not answer: nothing can be planned. */
export const HUB_DOWN_WORLD: World = {
  hub: { reachable: false, problem: "connect ENOENT /run/graphloom/hub.sock" },
  docker: { up: true, containers: [] },
  freeGiB: 50,
};

// ---------------------------------------------------------------------------
// Read payloads

const hubOf = (world: World): Payload => {
  const hub = world.hub ?? { reachable: true };
  return hub.reachable
    ? { reachable: true, hubId: "h-sample", version: "0.2.0", maxConcurrentRuns: 2, occupiedSlots: 1, archivedEntries: 120, ...(hub.counts !== undefined ? { counts: hub.counts } : {}), warnings: hub.warnings ?? [] }
    : { reachable: false, problem: hub.problem ?? "the hub did not answer" };
};

function inventoryPayload(world: World, input: Payload): Payload {
  const at = world.observedAt ?? OBSERVED_AT;
  const scope = input["scope"] as string;
  const category: CandidateCategory = scope === "archived" ? "purge" : input["rehearsal"] === true ? "rehearsal" : input["graph"] !== undefined ? "janitor" : (input["states"] as CandidateCategory[])[0]!;
  const stamp = (e: LiveEntry | ArchivedEntry): string => ("archivedAt" in e ? e.archivedAt : e.updatedAt);
  const cursor = typeof input["notBefore"] === "string" ? Date.parse(input["notBefore"]) : undefined;
  const notBefore = world.repeatFirstPage === true ? undefined : cursor;
  // As the executor lists them: oldest first, from the cursor (inclusive), cut to the limit and to what fits.
  const refusedBefore = new Set(world.refusedBefore ?? []);
  const inWindow = (world.inventories?.[category] ?? []).filter((e) => (notBefore === undefined || Date.parse(stamp(e)) >= notBefore) && (world.honourCutoff !== true || Date.parse(stamp(e)) < Date.parse(input["before"] as string)))
    .filter((e) => input["unindexed"] === true || !("unindexed" in e));
  const all = inWindow.filter((e) => input["purgeRefused"] === undefined || input["purgeRefused"] === refusedBefore.has(e.id)).sort((a, b) => Date.parse(stamp(a)) - Date.parse(stamp(b)) || (a.id < b.id ? -1 : 1))
    .filter((e) => notBefore === undefined || typeof input["afterId"] !== "string" || Date.parse(stamp(e)) > notBefore || e.id > input["afterId"]);
  const cutExtra = notBefore === undefined ? (world.cut?.[category] ?? 0) : 0;
  // The sample lists everything unless the world sets a page size (the real executor also honours `limit`; worlds do not need it).
  const listed = all.slice(0, world.pageSize ?? Infinity);
  const entries = listed.map((e) => ({ ...e, rehearsal: e.rehearsal === true, ...(scope === "live" ? { drained: true } : {}) }));
  const matched = all.length + cutExtra;
  return {
    operation: "run-inventory", observedAt: at, hub: { reachable: true }, scope, before: input["before"],
    ...(cursor !== undefined ? { notBefore: input["notBefore"] } : {}),
    windowComplete: !(world.incompleteWindows ?? []).includes(category),
    hubWindow: { matched, returned: all.length },
    ...(input["unindexed"] === true ? { unpurged: { total: (world.inventories?.purge ?? []).length + 40, refused: refusedBefore.size, reasons: refusedBefore.size > 0 ? [{ reason: "its worktree has uncommitted changes", count: refusedBefore.size }] : [], unindexed: (world.inventories?.purge ?? []).filter((e) => "unindexed" in e).length } } : {}),
    entries,
    counts: { matched, returned: entries.length, ...(input["purgeRefused"] !== undefined ? { refused: inWindow.filter((e) => refusedBefore.has(e.id)).length } : {}) },
    ...(matched > entries.length ? { truncated: { matched, returned: entries.length, reasons: ["limit"] } } : {}),
  };
}

/** A hub-purge-preview result for `ids`, as the executor words it (`items` in the order asked). */
export function previewPayload(world: World, ids: readonly string[]): Payload {
  const at = world.observedAt ?? OBSERVED_AT;
  if (world.previewHubProblem !== undefined) return { operation: "hub-purge-preview", observedAt: at, hub: { reachable: false, problem: world.previewHubProblem }, items: [], totalBytes: 0, notAttempted: ids.length };
  let totalBytes = 0;
  const items = ids.map((id): Payload => {
    const spec = world.previews?.[id] ?? { outcome: "would-remove" as const };
    if ("timedOut" in spec) return { id, outcome: "refused", timedOut: true, reason: "hub timed out after 30000 ms" };
    if ("refused" in spec) return { id, outcome: "refused", status: spec.status ?? 409, reason: spec.refused };
    const bytes = spec.bytes ?? (spec.outcome === "already-purged" ? 0 : 4096);
    totalBytes += bytes;
    return { id, outcome: spec.outcome, runId: `run-${id}`, bytes, worktree: spec.outcome === "would-remove" };
  });
  return { operation: "hub-purge-preview", observedAt: at, hub: { reachable: true }, totalBytes, notAttempted: 0, items };
}

/** A run-lookup result for `runIds`, as the executor words it. */
export function lookupPayload(world: World, runIds: readonly string[]): Payload {
  const at = world.observedAt ?? OBSERVED_AT;
  const counts: Record<string, number> = Object.fromEntries(RUN_STATES.map((state) => [state, 0]));
  if (world.lookupHubProblem !== undefined) return { operation: "run-lookup", observedAt: at, hub: { reachable: false, problem: world.lookupHubProblem }, counts, items: [], notAttempted: runIds.length };
  const items = runIds.map((runId): Payload => {
    const state = world.runStates?.[runId] ?? "unknown";
    counts[state] = (counts[state] ?? 0) + 1;
    return { runId, known: state !== "unknown", state, ...(state === "unknown" ? { reason: `run ${runId} is not known to this hub (the container may belong to another hub)` } : {}) };
  });
  return { operation: "run-lookup", observedAt: at, hub: { reachable: true }, counts, items, notAttempted: 0 };
}

/** The observing payloads for a world, in the order the jobs run (the sequence is the plugin's own `inspectState`). */
export function inspectPayloads(world: World, profile: Profile = DEFAULT_PROFILE): Payload[] {
  const at = world.observedAt ?? OBSERVED_AT;
  const docker = world.docker ?? { up: true, containers: [] };
  const out: Payload[] = [];
  /** A hub that remembers its refusals adds this run's at once. */
  const refusedBefore = world.refusedBefore?.slice();
  for (;;) {
    const state = inspectState(profile, out);
    if (state.kind !== "next") {
      if (state.kind === "problem") throw new Error(`sample world does not fit the inspect sequence: ${state.problem}`);
      return out;
    }
    const { key, input } = state.step;
    switch (key) {
      case "hub-health":
        out.push({ operation: "hub-health", observedAt: at, hub: hubOf(world) });
        break;
      case "docker-health":
        out.push({ operation: "docker-health", observedAt: at, docker: docker.up ? { cli: true, daemon: true, rootless: false, serverVersion: "27.3.1" } : { cli: true, daemon: false, problem: docker.problem ?? "the Docker daemon does not answer" } });
        break;
      case "disk-usage": {
        const free = Math.round((world.freeGiB ?? 100) * GIB);
        out.push({ operation: "disk-usage", observedAt: at, disk: world.diskProblem !== undefined ? { ok: false, problem: world.diskProblem } : { ok: true, path: "/var/lib/graphloom/hub", totalBytes: 500 * GIB, freeBytes: free, usedBytes: 500 * GIB - free, runFiles: world.runFiles ?? { ok: true, bytes: 3 * GIB, runs: 120, measured: 120, complete: true } } });
        break;
      }
      case "docker-list":
        out.push(docker.up
          ? { operation: "docker-list", observedAt: at, docker: { available: true }, total: (docker.containers ?? []).length, containers: (docker.containers ?? []).map((c) => ({ id: c.id, ...(c.name !== undefined ? { name: c.name } : {}), run: c.run, createdAt: c.createdAt, state: c.state, status: c.state })) }
          : { operation: "docker-list", observedAt: at, docker: { available: false, problem: docker.problem ?? "docker not found on PATH" }, containers: [], total: 0 });
        break;
      default:
        if (key.startsWith("purge-preview-")) {
          const payload = previewPayload(world, input["ids"] as string[]);
          out.push(payload);
          for (const item of payload["items"] as Payload[]) if (item["status"] === 409) refusedBefore?.push(item["id"] as string);
        }
        else if (key.startsWith("run-lookup-")) out.push(lookupPayload(world, input["runIds"] as string[]));
        else out.push(inventoryPayload({ ...world, ...(refusedBefore !== undefined ? { refusedBefore } : {}) }, input));
    }
  }
}

// ---------------------------------------------------------------------------
// Write payloads, in the executors' shape

export interface ItemOutcome { id: string; outcome: string; reason?: string; unsure?: boolean }

/** A write executor's result for `batch`, from the outcome each of its items came to (the default: every item acted on). */
export function writePayload(batch: Batch, outcomes?: ItemOutcome[], hub: Payload = { reachable: true }): Payload {
  const acted = { "hub-archive": "archived", "hub-purge": "purged", "docker-remove": "removed" }[batch.operation];
  const items = (outcomes ?? batch.ids.map((id): ItemOutcome => ({ id, outcome: acted }))).map(({ id, outcome, reason }) => ({ id, outcome, ...(reason !== undefined ? { reason } : {}) }));
  const counts: Record<string, number> = Object.fromEntries(OUTCOMES[batch.operation].map((k) => [k, 0]));
  for (const item of items) counts[item.outcome] = (counts[item.outcome] ?? 0) + 1;
  const unsure = new Set((outcomes ?? []).filter((o) => o.unsure === true).map((o) => o.id));
  return {
    operation: batch.operation, observedAt: OBSERVED_AT,
    ...(batch.operation === "docker-remove" ? { docker: { available: true }, hub } : { hub }),
    ...(batch.operation === "hub-purge" ? { bytesFreed: 0 } : {}),
    counts,
    acted: items.filter((i) => i.outcome === acted).map((i) => i.id),
    unknown: items.filter((i) => i.outcome === "timedOut" || i.outcome === "inProgress" || unsure.has(i.id)).map((i) => i.id),
    items,
  };
}

export const writeOperationOf = (payload: Payload): WriteOperation => payload["operation"] as WriteOperation;

// ---------------------------------------------------------------------------
// Evidence records, as the controller would hold them

let seq = 0;
export function evidenceOf(stageId: string, executorOperation: string, payload: Payload): EvidenceRecord {
  seq += 1;
  return {
    ref: `sample-${seq}`,
    kind: "other",
    generation: 1,
    payload: { hubMaintenance: payload, producer: { operationId: `op-${seq}`, stageId, purpose: "diagnostic", readOnly: false, kind: "command", executorId: `${EXECUTOR_PREFIX}${executorOperation}` } },
  };
}

export const inspectEvidence = (payloads: Payload[]): EvidenceRecord[] => payloads.map((p) => evidenceOf(HOUSEKEEPING_STAGE, String(p["operation"]), p));
export const recordEvidence = (label: string, data: unknown): EvidenceRecord => evidenceOf(HOUSEKEEPING_STAGE, "record", { operation: "record", label, data: JSON.parse(JSON.stringify(data)) as unknown });

export interface Run {
  profile: Profile;
  payloads: Payload[];
  plan: Plan;
  batches: Batch[];
  /** Write payloads, one per batch, as given (default: everything acted on). */
  writes: Payload[];
  results: WriteResult[];
}

/** Everything a run of `world` under `profile` produces, for a write behaviour (`outcomes` per batch index). */
export function runOf(world: World, profile: Profile = DEFAULT_PROFILE, outcomes: Record<number, ItemOutcome[]> = {}, writeHub?: Payload): Run {
  const payloads = inspectPayloads(world, profile);
  const observations = parseObservations(payloads, profile);
  const plan = makePlan(observations, profile);
  const batches = profile.apply ? batchesOf(plan) : [];
  const writes = batches.map((b, i) => writePayload(b, outcomes[i], writeHub));
  const results = writes.map((w) => {
    const parsed = parseWrite(w);
    if (!parsed.ok) throw new Error(parsed.problem);
    return parsed.value;
  });
  return { profile, payloads, plan, batches, writes, results };
}

/** A complete evidence list for a run: inspect, plan record, writes, apply record and report record. */
export function fullEvidence(run: Run): EvidenceRecord[] {
  const observations = parseObservations(run.payloads, run.profile);
  return [
    ...inspectEvidence(run.payloads),
    ...planRecords(run.plan).map((part) => recordEvidence("plan", part)),
    ...run.writes.map((w) => evidenceOf(HOUSEKEEPING_STAGE, String(w["operation"]), w)),
    recordEvidence("apply", applyRecord(run.plan, run.profile, run.batches, run.results)),
    recordEvidence("report", buildReport(observations, run.plan, run.profile, run.results)),
  ];
}
