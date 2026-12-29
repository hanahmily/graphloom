// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { DEFAULT_PREVIEW_LIMIT, MAX_ARCHIVE_BATCH, MAX_ARCHIVES_PER_RUN, MAX_HIGH_WATER, MAX_PREVIEW_LIMIT, MAX_PURGE_BATCH, MAX_PURGES_PER_RUN, MAX_REMOVE_BATCH } from "./constants.js";

/** The janitor's profile (the task's config), checked and with its defaults applied. */
export interface Profile {
  name: string;
  /** false: report only. true: apply the plan, which also needs the runner config's `hubMaintenance.allowWrites`. */
  apply: boolean;
  docker: { minAgeHours: number };
  health: { minFreeDiskGiB: number };
  limits: { maxRemovalsPerRun: number };
  history: {
    archiveSucceededAfterDays: number;
    archiveCanceledAfterDays: number;
    archiveFailedAfterDays: number;
    archiveRehearsalsAfterDays: number;
    archiveJanitorRunsAfterDays: number;
    purgeAfterDays: number;
    /** Most runs archived in one run of the janitor, in batches of what one executor call takes. */
    maxArchivesPerRun: number;
    /** With more submissions retained than this, succeeded runs are archived before their age, oldest first, until the hub is back at it. Absent: never. */
    highWaterSubmissions?: number;
    /** Most runs purged in one run of the janitor, in batches of what one executor call takes. */
    maxPurgesPerRun: number;
    /** Most oldest-first purge candidates previewed (the hub's dry run) while looking for `maxPurgesPerRun` purgeable ones. */
    purgePreviewLimit: number;
  };
}

export class ProfileError extends Error {
  constructor(message: string) {
    super(`hub-janitor profile: ${message}`);
    this.name = "ProfileError";
  }
}

const MAX_DAYS = 3650;
const MAX_HOURS = 24 * 365;

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

function need(ok: boolean, message: string): asserts ok {
  if (!ok) throw new ProfileError(message);
}

/** Unknown keys are refused: a misspelled setting must not silently leave a default in force. */
function section(config: Record<string, unknown>, name: string, allowed: readonly string[]): Record<string, unknown> {
  const value = config[name];
  if (value === undefined) return {};
  need(isObject(value), `${name} must be an object`);
  for (const key of Object.keys(value)) need(allowed.includes(key), `${name}.${key} is not a setting (settings: ${allowed.join(", ")})`);
  return value;
}

function integer(where: string, value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  need(typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max, `${where} must be a whole number from ${min} to ${max}`);
  return value;
}

/**
 * The profile the task's config holds, checked, or a ProfileError naming the
 * first problem. Deterministic: the same config always gives the same profile.
 */
export function parseProfile(config: unknown): Profile {
  if (config === undefined) throw new ProfileError("the task names no profile: set config: to a profile JSON file in the task file");
  need(isObject(config), "the config must be a JSON object");
  for (const key of Object.keys(config)) need(["name", "apply", "docker", "health", "limits", "history", "loop"].includes(key), `${key} is not a setting (settings: name, apply, docker, health, limits, history, loop)`);
  need(typeof config.name === "string" && config.name.trim() !== "", "name is required");
  need(config.apply === undefined || typeof config.apply === "boolean", "apply must be true or false");
  // `loop` marks a profile that can be looped (docs/design-loop.md); the schedule lives in the loop file, so nothing is set here.
  if (config.loop !== undefined) {
    need(isObject(config.loop), "loop must be an object");
    need(Object.keys(config.loop).length === 0, "loop must be empty: the schedule is the loop file's");
  }

  const docker = section(config, "docker", ["minAgeHours"]);
  const health = section(config, "health", ["minFreeDiskGiB"]);
  // A byte cap is refused, not accepted and ignored: nothing reads a byte figure per candidate, so nothing could enforce it.
  need(!isObject(config.limits) || !("maxBytesPerRun" in config.limits), "limits.maxBytesPerRun is not supported: nothing enforces a byte cap; use history.maxPurgesPerRun");
  const limits = section(config, "limits", ["maxRemovalsPerRun"]);
  const history = section(config, "history", [
    "archiveSucceededAfterDays", "archiveCanceledAfterDays", "archiveFailedAfterDays", "archiveRehearsalsAfterDays",
    "archiveJanitorRunsAfterDays", "purgeAfterDays", "maxArchivesPerRun", "highWaterSubmissions", "maxPurgesPerRun", "purgePreviewLimit",
  ]);

  if (health.minFreeDiskGiB !== undefined) {
    need(typeof health.minFreeDiskGiB === "number" && Number.isFinite(health.minFreeDiskGiB) && health.minFreeDiskGiB > 0 && health.minFreeDiskGiB <= 1_000_000, "health.minFreeDiskGiB must be a positive number");
  }

  const maxPurgesPerRun = integer("history.maxPurgesPerRun", history.maxPurgesPerRun, MAX_PURGE_BATCH, 1, MAX_PURGES_PER_RUN);
  const resolved: Profile = {
    name: config.name.trim(),
    apply: config.apply === true,
    docker: { minAgeHours: integer("docker.minAgeHours", docker.minAgeHours, 24, 1, MAX_HOURS) },
    health: { minFreeDiskGiB: (health.minFreeDiskGiB as number | undefined) ?? 10 },
    limits: {
      maxRemovalsPerRun: integer("limits.maxRemovalsPerRun", limits.maxRemovalsPerRun, MAX_REMOVE_BATCH, 1, MAX_REMOVE_BATCH),
    },
    history: {
      archiveSucceededAfterDays: integer("history.archiveSucceededAfterDays", history.archiveSucceededAfterDays, 14, 1, MAX_DAYS),
      archiveCanceledAfterDays: integer("history.archiveCanceledAfterDays", history.archiveCanceledAfterDays, 14, 1, MAX_DAYS),
      archiveFailedAfterDays: integer("history.archiveFailedAfterDays", history.archiveFailedAfterDays, 30, 1, MAX_DAYS),
      archiveRehearsalsAfterDays: integer("history.archiveRehearsalsAfterDays", history.archiveRehearsalsAfterDays, 1, 1, MAX_DAYS),
      archiveJanitorRunsAfterDays: integer("history.archiveJanitorRunsAfterDays", history.archiveJanitorRunsAfterDays, 7, 1, MAX_DAYS),
      purgeAfterDays: integer("history.purgeAfterDays", history.purgeAfterDays, 90, 2, MAX_DAYS),
      maxArchivesPerRun: integer("history.maxArchivesPerRun", history.maxArchivesPerRun, MAX_ARCHIVE_BATCH, 1, MAX_ARCHIVES_PER_RUN),
      ...(history.highWaterSubmissions !== undefined ? { highWaterSubmissions: integer("history.highWaterSubmissions", history.highWaterSubmissions, 0, 1, MAX_HIGH_WATER) } : {}),
      maxPurgesPerRun,
      purgePreviewLimit: integer("history.purgePreviewLimit", history.purgePreviewLimit, Math.max(DEFAULT_PREVIEW_LIMIT, 2 * maxPurgesPerRun), 1, MAX_PREVIEW_LIMIT),
    },
  };
  // A purge counts from the archive time, so it must wait longer than any archive age: a run is never purged sooner than it could have been archived.
  const h = resolved.history;
  need(h.purgePreviewLimit >= h.maxPurgesPerRun, `history.purgePreviewLimit (${h.purgePreviewLimit}) must be at least history.maxPurgesPerRun (${h.maxPurgesPerRun}): the janitor must be able to preview as many candidates as it may purge`);
  for (const key of ["archiveSucceededAfterDays", "archiveCanceledAfterDays", "archiveFailedAfterDays", "archiveRehearsalsAfterDays", "archiveJanitorRunsAfterDays"] as const) {
    need(h.purgeAfterDays > h[key], `history.purgeAfterDays (${h.purgeAfterDays}) must be greater than history.${key} (${h[key]}): a purge comes after the archive`);
  }
  return resolved;
}
