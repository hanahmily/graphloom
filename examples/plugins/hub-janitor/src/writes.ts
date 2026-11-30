// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The write jobs of the apply stage and how their results are read.
 *
 * What happened is what the executors' `acted` and `unknown` arrays and their
 * per-outcome `counts` say (they are never cut); the per-item rows explain
 * them and may be cut, in which case nothing is inferred from a missing row.
 * A hub that was unreachable, or an item `notAttempted`, is nothing done.
 */
import { MAX_ARCHIVE_BATCH, MAX_PURGE_BATCH, MAX_REMOVE_BATCH, WRITE_OPERATIONS, type WriteOperation } from "./constants.js";
import { isRecord, type Payload } from "./observations.js";
import type { Plan } from "./plan.js";

export interface Batch {
  operation: WriteOperation;
  ids: string[];
  input: Payload;
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** The write jobs a plan means, in the order they run: containers first, then archives, then purges of runs archived long ago. */
export function batchesOf(plan: Plan): Batch[] {
  return [
    ...chunks(plan.dockerRemove, MAX_REMOVE_BATCH).map((items): Batch => ({ operation: "docker-remove", ids: [...items], input: { ids: [...items] } })),
    ...chunks(plan.archive, MAX_ARCHIVE_BATCH).map((items): Batch => ({
      operation: "hub-archive", ids: items.map((i) => i.id),
      input: { items: items.map((i) => ({ id: i.id, expectState: i.expectState, expectUpdatedAt: i.expectUpdatedAt })) },
    })),
    // A purge without its cutoff is never sent: the executor re-checks every item against it.
    ...(plan.purgeBefore === undefined ? [] : chunks(plan.purge, MAX_PURGE_BATCH).map((items): Batch => ({
      operation: "hub-purge", ids: items.map((i) => i.id),
      input: { items: items.map((i) => ({ id: i.id, archivedBefore: plan.purgeBefore! })) },
    }))),
  ];
}

/** Every outcome word each write executor uses, and the ones that mean the item was acted on. */
export const OUTCOMES: Record<WriteOperation, readonly string[]> = {
  "hub-archive": ["archived", "already", "refused", "failed", "timedOut", "notAttempted"],
  "hub-purge": ["purged", "already", "refused", "inProgress", "timedOut", "failed", "notAttempted"],
  "docker-remove": ["removed", "already", "refused", "failed", "timedOut", "notAttempted"],
};
export const ACTED: Record<WriteOperation, string> = { "hub-archive": "archived", "hub-purge": "purged", "docker-remove": "removed" };

export interface Row { id: string; outcome: string; reason?: string }
export interface WriteResult {
  operation: WriteOperation;
  counts: Record<string, number>;
  acted: string[];
  unknown: string[];
  rows: Row[];
  /** The executor cut its per-item rows; `acted`, `unknown` and `counts` are whole. */
  rowsCut: boolean;
  /** The hub (or Docker, for a removal) could not be relied on during the batch. */
  unreliable?: string;
  bytesFreed?: number;
}

const strings = (v: unknown): string[] | undefined => (Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : undefined);

export function parseWrite(payload: Payload): { ok: true; value: WriteResult } | { ok: false; problem: string } {
  const operation = payload["operation"];
  if (!WRITE_OPERATIONS.includes(operation as WriteOperation)) return { ok: false, problem: `${String(operation)} is not a write operation` };
  const op = operation as WriteOperation;
  const counts: Record<string, number> = {};
  if (!isRecord(payload["counts"])) return { ok: false, problem: `${op}: the result has no counts` };
  for (const [k, v] of Object.entries(payload["counts"])) {
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0) return { ok: false, problem: `${op}: counts.${k} is not a count` };
    counts[k] = v;
  }
  const acted = strings(payload["acted"]);
  const unknown = strings(payload["unknown"]);
  if (acted === undefined || unknown === undefined) return { ok: false, problem: `${op}: the result has no acted and unknown lists` };
  if (!Array.isArray(payload["items"])) return { ok: false, problem: `${op}: the result has no items` };
  const rows: Row[] = [];
  for (const row of payload["items"]) {
    if (!isRecord(row) || typeof row["id"] !== "string" || typeof row["outcome"] !== "string") return { ok: false, problem: `${op}: an item row has no id and outcome` };
    rows.push({ id: row["id"], outcome: row["outcome"], ...(typeof row["reason"] === "string" ? { reason: row["reason"] } : {}) });
  }
  const hub = isRecord(payload["hub"]) ? payload["hub"] : undefined;
  const docker = isRecord(payload["docker"]) ? payload["docker"] : undefined;
  let unreliable: string | undefined;
  if (hub !== undefined && hub["reachable"] === false) unreliable = `the hub could not be relied on: ${String(hub["problem"] ?? "no reason given")}`;
  else if (hub !== undefined && typeof hub["problem"] === "string") unreliable = hub["problem"];
  else if (docker !== undefined && docker["available"] === false) unreliable = `Docker could not be relied on: ${String(docker["problem"] ?? "no reason given")}`;
  else if (docker !== undefined && typeof docker["problem"] === "string") unreliable = docker["problem"];
  const bytes = payload["bytesFreed"];
  return {
    ok: true,
    value: {
      operation: op, counts, acted, unknown, rows,
      rowsCut: isRecord(payload["truncated"]) && payload["truncated"]["items"] !== undefined,
      ...(unreliable !== undefined ? { unreliable: unreliable.slice(0, 300) } : {}),
      ...(typeof bytes === "number" ? { bytesFreed: bytes } : {}),
    },
  };
}

/** Why a batch's result does not match the batch that was sent, or undefined when it does. */
export function batchProblem(batch: Batch, result: WriteResult): string | undefined {
  if (result.operation !== batch.operation) return `the result is ${result.operation}, the batch was ${batch.operation}`;
  const vocabulary = OUTCOMES[batch.operation];
  const planned = new Set(batch.ids);
  for (const key of Object.keys(result.counts)) if (!vocabulary.includes(key)) return `${batch.operation} counted an outcome it does not have: ${key}`;
  const total = Object.values(result.counts).reduce((a, b) => a + b, 0);
  if (total !== batch.ids.length) return `${batch.operation}: ${total} outcome(s) counted for ${batch.ids.length} planned item(s): every planned item must have an outcome`;
  for (const id of result.acted) if (!planned.has(id)) return `${batch.operation} acted on ${id}, which is not in the plan`;
  for (const id of result.unknown) if (!planned.has(id)) return `${batch.operation} reports an unknown outcome for ${id}, which is not in the plan`;
  for (const row of result.rows) {
    if (!planned.has(row.id)) return `${batch.operation} reports ${row.id}, which is not in the plan`;
    if (!vocabulary.includes(row.outcome)) return `${batch.operation} gave ${row.id} an outcome it does not have: ${row.outcome}`;
  }
  const acted = ACTED[batch.operation];
  if ((result.counts[acted] ?? 0) !== result.acted.length) return `${batch.operation}: ${result.counts[acted] ?? 0} counted ${acted} but ${result.acted.length} acted id(s) listed`;
  if (new Set(result.acted).size !== result.acted.length) return `${batch.operation}: an id is listed as acted on twice`;
  if (result.unknown.length < (result.counts["timedOut"] ?? 0) + (result.counts["inProgress"] ?? 0)) return `${batch.operation}: fewer unknown ids than timed out or in-progress items`;
  if (!result.rowsCut) {
    if (result.rows.length !== batch.ids.length) return `${batch.operation}: ${result.rows.length} item row(s) for ${batch.ids.length} planned item(s) and none cut`;
    const recount: Record<string, number> = {};
    for (const row of result.rows) recount[row.outcome] = (recount[row.outcome] ?? 0) + 1;
    for (const key of new Set([...Object.keys(recount), ...Object.keys(result.counts)])) {
      if ((recount[key] ?? 0) !== (result.counts[key] ?? 0)) return `${batch.operation}: the item rows and the counts disagree on ${key}`;
    }
    const rowsActed = result.rows.filter((r) => r.outcome === acted).map((r) => r.id).sort();
    if (JSON.stringify(rowsActed) !== JSON.stringify([...result.acted].sort())) return `${batch.operation}: the acted list is not the items that were ${acted}`;
  }
  return undefined;
}

/** What each planned id came to, by the executors' own words. */
export interface Outcomes {
  acted: Record<WriteOperation, string[]>;
  unknown: string[];
  refused: { id: string; reason: string }[];
  failed: { id: string; reason: string }[];
  already: number;
  notAttempted: number;
  bytesFreed: number;
  unreliable: string[];
  rowsCut: boolean;
}

export function outcomesOf(results: readonly WriteResult[]): Outcomes {
  const out: Outcomes = { acted: { "hub-archive": [], "hub-purge": [], "docker-remove": [] }, unknown: [], refused: [], failed: [], already: 0, notAttempted: 0, bytesFreed: 0, unreliable: [], rowsCut: false };
  for (const result of results) {
    out.acted[result.operation].push(...result.acted);
    out.unknown.push(...result.unknown);
    out.already += result.counts["already"] ?? 0;
    out.notAttempted += result.counts["notAttempted"] ?? 0;
    out.bytesFreed += result.bytesFreed ?? 0;
    if (result.unreliable !== undefined) out.unreliable.push(`${result.operation}: ${result.unreliable}`);
    if (result.rowsCut) out.rowsCut = true;
    const unknown = new Set(result.unknown);
    for (const row of result.rows) {
      if (unknown.has(row.id)) continue;
      if (row.outcome === "refused") out.refused.push({ id: row.id, reason: row.reason ?? "refused" });
      else if (row.outcome === "failed") out.failed.push({ id: row.id, reason: row.reason ?? "failed" });
    }
  }
  return out;
}
