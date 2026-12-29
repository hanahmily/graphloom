// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import os from "node:os";
import path from "node:path";
import { diskHoldReason, freeDiskBytes, lowFreeDisk, type FreeDiskReader } from "@graphloom/hub";
import type { HubStorage, HubSubmission } from "@graphloom/sdk";
import type { DoctorCheck } from "./doctor.js";
import type { HubServiceConfig } from "./hub-config.js";
import { STORAGE_HIGH_PERCENT, storageText } from "./hub-events.js";

/**
 * `hub doctor`'s free-disk check (docs/design-run-hub.md §6.4): the volumes a launch writes to (the hub's state, the temp directory
 * and the repositories of the submissions held for disk) against `minFreeDiskGiB`. A warn, never a fail: the hub holds the launch
 * and starts it when space is back.
 */
export async function diskChecks(config: HubServiceConfig, submissions: readonly HubSubmission[], read: FreeDiskReader = freeDiskBytes): Promise<DoctorCheck[]> {
  const min = config.minFreeDiskGiB ?? 0;
  if (!(min > 0)) return [{ section: "host", name: "hub free disk", status: "pass", detail: "the launch gate is off (minFreeDiskGiB 0 in hub.json)" }];
  const held = submissions.filter((item) => item.state === "queued" && item.diskHold !== undefined);
  const paths = [...new Set([config.directory, os.tmpdir(), ...held.map((item) => item.input.repoPath)].map((p) => path.resolve(p)))];
  const warnings: DoctorCheck[] = [];
  for (const dir of paths) {
    const low = await lowFreeDisk([dir], min, read);
    if (low !== undefined) {
      warnings.push({ section: "host", name: "hub free disk", status: "warn", detail: `${diskHoldReason(low)}${held.length > 0 ? `; ${held.length} launch${held.length === 1 ? " is" : "es are"} held` : ""}`, fix: "free space on that volume (graphloom hub archive and purge, the hub janitor graph, docker system prune), or lower minFreeDiskGiB in hub.json and restart the hub" });
    }
  }
  return warnings.length > 0 ? warnings : [{ section: "host", name: "hub free disk", status: "pass", detail: `at least ${min} GiB free on ${paths.join(", ")}` }];
}

/** `hub doctor`'s check of how full the hub's durable state is (docs/design-run-hub.md §4.4): a warn at the mark, a fail once a new submission is refused. */
export function storageCheck(use: HubStorage): DoctorCheck {
  const status = use.room <= 0 ? "fail" : use.usedPercent >= STORAGE_HIGH_PERCENT ? "warn" : "pass";
  return {
    section: "host", name: "hub storage", status, detail: `${storageText(use)}${use.room <= 0 ? "; new submissions are refused" : ""}`,
    ...(status === "pass" ? {} : { fix: "archive finished submissions (graphloom hub archive <submission>, or let the hub janitor graph archive more of them)" }),
  };
}
