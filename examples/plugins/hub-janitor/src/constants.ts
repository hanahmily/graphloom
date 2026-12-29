// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { ExecutorPin } from "@graphloom/sdk";

export const GRAPH_ID = "hub-janitor";
export const GRAPH_VERSION = "0.4.0";
export const PRIVATE_STATE_SCHEMA = "hub-janitor-private-v1";

/** The graph's one node: it inspects, plans, applies (with `apply: true`) and reports, as jobs in that order. */
export const HOUSEKEEPING_STAGE = "housekeeping";

export const REQUIREMENT_OBSERVATIONS = "observations-complete";
export const REQUIREMENT_PLAN = "plan-recorded";
export const REQUIREMENT_APPLY = "apply-matches-plan";
export const REQUIREMENT_REPORT = "report";

/** The executor package's id prefix and version (a plugin cannot import the package, so the contract is spelled here). */
export const EXECUTOR_PREFIX = "graphloom.hub-maintenance/";
export const EXECUTOR_VERSION = "1";

export type ReadOperation = "hub-health" | "docker-health" | "disk-usage" | "docker-list" | "run-inventory" | "hub-purge-preview" | "run-lookup" | "record";
export type WriteOperation = "hub-archive" | "hub-purge" | "docker-remove";
export const READ_OPERATIONS: readonly ReadOperation[] = ["hub-health", "docker-health", "disk-usage", "docker-list", "run-inventory", "hub-purge-preview", "run-lookup", "record"];
export const WRITE_OPERATIONS: readonly WriteOperation[] = ["docker-remove", "hub-archive", "hub-purge"];

export function executorPin(operation: ReadOperation | WriteOperation): ExecutorPin {
  return { id: `${EXECUTOR_PREFIX}${operation}`, version: EXECUTOR_VERSION };
}

/** The runner config keys that serve the executors. */
export const READ_GRANT = "hubMaintenance.allowUnrestricted";
export const WRITE_GRANT = "hubMaintenance.allowWrites";

/**
 * Per-call caps of the executors (executors/hub-maintenance/src/executors.ts). The per-run cap of removals stays within them;
 * archives and purges go in as many calls as `history.maxArchivesPerRun` and `history.maxPurgesPerRun` need.
 */
export const MAX_ARCHIVE_BATCH = 50;
export const MAX_PURGE_BATCH = 20;
export const MAX_REMOVE_BATCH = 50;
/**
 * The run ids `run-lookup` accepts (its input schema's pattern in executors/hub-maintenance/src/executors.ts, SAFE_ID). A
 * plugin may not import the executor package, so the pattern is spelled here; apps/graphloom/test/hub-janitor-integration.test.ts
 * asserts the two are equal. A container label that does not match is never looked up and never removed.
 */
export const SAFE_RUN_ID = /^[A-Za-z0-9._-]{1,128}$/;
export const SAFE_RUN_ID_SOURCE = "^[A-Za-z0-9._-]{1,128}$";
/** Ids one hub-purge-preview call takes, and runs one run-lookup call takes. */
export const MAX_PREVIEW_BATCH = 20;
export const MAX_LOOKUP_BATCH = 50;
/** The most `history.maxArchivesPerRun` may be (docs/design-hub-janitor.md section 7 has the jobs it takes); absent, it stays one batch. */
export const MAX_ARCHIVES_PER_RUN = 1000;
/** The most `history.maxPurgesPerRun` may be; absent, it stays one batch. */
export const MAX_PURGES_PER_RUN = 500;
/** Most further inventory pages one run reads for the archive candidates, all categories together (a page lists what fits 16 KiB, about 75 entries). */
export const MAX_ARCHIVE_PAGES = 30;
/** The most `history.highWaterSubmissions` may be: the hub never retains more. Absent, nothing is archived before its age. */
export const MAX_HIGH_WATER = 10_000;
/** A succeeded run is never archived younger than this, however full the hub is. */
export const EARLY_MIN_AGE_DAYS = 1;
/** The most `history.purgePreviewLimit` may be, and what it is unless the profile raises `maxPurgesPerRun` over half of it. */
export const MAX_PREVIEW_LIMIT = 1000;
export const DEFAULT_PREVIEW_LIMIT = 200;
/** Most inventory pages one run reads for the purge candidates (each lists what fits 16 KiB, about 75 entries). */
export const MAX_PURGE_PAGES = 20;
/** Runs looked up for the containers are at most this many times the removal cap. */
export const LOOKUP_FACTOR = 2;
/** Most entries one run-inventory call returns. */
export const MAX_INVENTORY_LIMIT = 500;

/** The record executor accepts at most 12,000 bytes of data; each part of the plan, the apply record and the report stay under this. */
export const MAX_RECORD_BYTES = 11_500;

export const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;
export const GIB = 1024 ** 3;
