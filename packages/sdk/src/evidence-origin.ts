// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Who produced an evidence record (docs/design-typescript-core.md, "Evidence
 * origin"). A supervisor's job can return the same shape as the graph's own
 * (a decision record, a check's output), so a reader that means "my own job's
 * output" must not match by shape alone. A record kept before origins existed
 * has none: its origin is unknown, and a reader falls back to what it did before.
 */
import type { EvidenceOriginBy, EvidenceRecord } from "./types.js";

/** The origin of `record`, `unknown` when it carries none (an older state, or controller bookkeeping). */
export function evidenceOriginOf(record: Pick<EvidenceRecord, "origin">): EvidenceOriginBy | "unknown" {
  return record.origin?.by ?? "unknown";
}

/** True when a graph decision dispatched the job that produced `record`; false for any other or unknown origin. */
export function isGraphOwn(record: Pick<EvidenceRecord, "origin">): boolean {
  return record.origin?.by === "graph";
}

/**
 * The evidence the graph's own jobs produced, in order. A record with no origin
 * is kept by default (`unknown: "keep"`, what every reader did before origins):
 * pass `unknown: "drop"` to keep only what is known to be the graph's.
 */
export function graphEvidence<T extends Pick<EvidenceRecord, "origin">>(records: readonly T[], options: { unknown?: "keep" | "drop" } = {}): T[] {
  const keepUnknown = (options.unknown ?? "keep") === "keep";
  return records.filter((r) => (r.origin === undefined ? keepUnknown : r.origin.by === "graph"));
}
