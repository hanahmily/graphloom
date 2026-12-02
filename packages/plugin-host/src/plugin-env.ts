// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { EVIDENCE_STORE_ENV } from "@graphloom/sdk";

/**
 * Minimal env for plugin children — no inherited credentials or preload hooks.
 * `evidenceStore` is the run's `<stateDir>/evidence`: the worker reads externalized evidence parts from it
 * (EVIDENCE_STORE_ENV). It is always the run's own directory, never a value inherited from the controller's environment.
 * `base` is the environment the allowlist reads from (the caller's own, `process.env` by default); every plugin host,
 * in a run or outside one (`task new`, check, rehearse, replay), gets this environment, so no token reaches plugin code.
 */
export function sanitizedPluginEnv(bundlePath: string, evidenceStore?: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const allow = [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "TMPDIR",
    "TMP",
    "TEMP",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TZ",
    "TERM",
    // The wire bound (packages/sdk validate.ts): the plugin worker parses the controller's requests with it, so an
    // operator's raised bound must reach the worker too, not only the controller's side.
    "GRAPHLOOM_MAX_WIRE_BYTES",
  ] as const;
  const env: NodeJS.ProcessEnv = {
    GRAPHLOOM_PLUGIN_CWD: bundlePath,
  };
  for (const key of allow) {
    const value = base[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  if (evidenceStore !== undefined) {
    env[EVIDENCE_STORE_ENV] = evidenceStore;
  }
  return env;
}
