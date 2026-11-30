// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { ExecutorPin } from "@graphloom/sdk";

export const GRAPH_ID = "hub-janitor";
export const GRAPH_VERSION = "0.1.0";
export const PRIVATE_STATE_SCHEMA = "hub-janitor-private-v1";

export const INSPECT_STAGE = "inspect";
export const PLAN_STAGE = "plan";
export const APPLY_STAGE = "apply";
export const REPORT_STAGE = "report";

export const REQUIREMENT_OBSERVATIONS = "observations-complete";
export const REQUIREMENT_PLAN = "plan-recorded";
export const REQUIREMENT_APPLY = "apply-matches-plan";
export const REQUIREMENT_REPORT = "report";

/** The executor package's id prefix and version (a plugin cannot import the package, so the contract is spelled here). */
export const EXECUTOR_PREFIX = "graphloom.hub-maintenance/";
export const EXECUTOR_VERSION = "1";

export type ReadOperation = "hub-health" | "docker-health" | "disk-usage" | "docker-list" | "run-inventory" | "record";
export type WriteOperation = "hub-archive" | "hub-purge" | "docker-remove";
export const WRITE_OPERATIONS: readonly WriteOperation[] = ["docker-remove", "hub-archive", "hub-purge"];

export function executorPin(operation: ReadOperation | WriteOperation): ExecutorPin {
  return { id: `${EXECUTOR_PREFIX}${operation}`, version: EXECUTOR_VERSION };
}

/** The runner config keys that serve the executors. */
export const READ_GRANT = "hubMaintenance.allowUnrestricted";
export const WRITE_GRANT = "hubMaintenance.allowWrites";

/** Per-call caps of the executors (executors/hub-maintenance/src/executors.ts): a profile's per-run caps stay within them. */
export const MAX_ARCHIVE_BATCH = 50;
export const MAX_PURGE_BATCH = 20;
export const MAX_REMOVE_BATCH = 50;
/** Most entries one run-inventory call returns. */
export const MAX_INVENTORY_LIMIT = 500;

/** The hub refuses new submissions at this many retained ones (docs/design-hub-janitor.md section 7). */
export const HUB_QUEUE_CAP = 10_000;

/** The record executor accepts at most 12,000 bytes of data; the plan, the apply record and the report stay under this. */
export const MAX_RECORD_BYTES = 11_500;

export const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;
export const GIB = 1024 ** 3;
