// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { fileURLToPath } from "node:url";
import type { ExecutorBinding, ExecutorPackageManifest } from "@graphloom/sdk";

/** Qualified ids served by this package. All of them read; no write executor exists yet. */
export const HUB_MAINTENANCE_EXECUTOR_IDS = [
  "graphloom.hub-maintenance/hub-health",
  "graphloom.hub-maintenance/docker-health",
  "graphloom.hub-maintenance/disk-usage",
  "graphloom.hub-maintenance/docker-list",
  "graphloom.hub-maintenance/run-inventory",
  "graphloom.hub-maintenance/hub-purge-preview",
  "graphloom.hub-maintenance/record",
] as const;

/** Where a launched run finds the hub's socket and state directory (set by the hub on every launch). */
export const HUB_SOCKET_ENV = "GRAPHLOOM_HUB_SOCKET";
export const HUB_STATE_ENV = "GRAPHLOOM_HUB_STATE";

/**
 * Host-facing declaration; the host runs `entryModule` in an executor process and never imports it.
 * The package talks to the host's Docker and the hub's Unix socket, so it cannot be sandboxed:
 * serving it needs the operator's explicit consent (`hubMaintenanceBinding`).
 */
export const hubMaintenanceExecutorPackage: ExecutorPackageManifest = {
  name: "@graphloom/executor-hub-maintenance",
  entryModule: fileURLToPath(new URL("./executors.js", import.meta.url)),
  executorIds: HUB_MAINTENANCE_EXECUTOR_IDS,
  isolation: "unrestricted",
};

/** The rehearsal stand-in's entry module: serves every id from the scenario's recorded reads and never touches the host. */
export const hubMaintenanceRehearsalModule = fileURLToPath(new URL("./rehearsal/hub-maintenance-standin.js", import.meta.url));

export interface HubMaintenanceBindingOptions {
  /**
   * Allow write executors. Off by default. No write executor exists in this
   * version, so it changes nothing yet; it is the seam the write operations use.
   */
  allowWrites?: boolean;
  /** Wall-clock limit (ms) for one job in the package's executor process. */
  timeoutMs?: number;
}

/** Operator binding: consents to running the package unrestricted, reads only unless writes are allowed. */
export function hubMaintenanceBinding(options: HubMaintenanceBindingOptions = {}): ExecutorBinding {
  return {
    allowedEffects: options.allowWrites === true ? ["read", "write"] : ["read"],
    allowUnrestricted: true,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  };
}
