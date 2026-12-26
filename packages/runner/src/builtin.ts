// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { ExecutorBinding, ExecutorPackageManifest } from "@graphloom/sdk";
import type { HostSocketGroup } from "./host-sockets.js";
import type { GoMemoryLimitSetting } from "./go-memory-limit.js";
import { BUILTIN_EXECUTOR_NAMESPACE, createChildExecutorRunner } from "./registry.js";
import { assertSandboxSupported, packageRootOf } from "./sandbox.js";
import type { DockerSandboxOptions } from "./sandbox-docker.js";
import type { Runner } from "./types.js";

export interface BuiltinExecutorPackage extends ExecutorBinding {
  manifest: ExecutorPackageManifest;
  /**
   * Variables an unrestricted package's process must not inherit from the runner's environment (a credential another
   * package is bound to, which the operator exported): removed after the copy, before the package's own `env`.
   */
  withoutEnv?: readonly string[];
}

export interface BuiltinExecutorRunnerOptions {
  /** Explicitly audited packages whose execution stays in the launch process tree. */
  managedProcessOnly?: boolean;
  /** Built-in packages to serve, each with the operator's grants. */
  packages: readonly BuiltinExecutorPackage[];
  /** Runner for every job no listed package serves. */
  fallback: Runner;
  /** Per-job timeout (ms) for packages whose binding sets none. Default 30_000. */
  timeoutMs?: number;
  /** After a timeout or stop, how long an executor gets to stop before its process is killed. Default: the child runner's (10 s). */
  stopGraceMs?: number;
  /** Override the runner's worker entry (tests). */
  workerModule?: string;
  /** The operator's limits on docker-confined command jobs (runner config `docker`). */
  docker?: DockerSandboxOptions;
  /** Host control socket groups bwrap-confined jobs may reach (runner config `confinement.exposeHostSockets`); default none. */
  exposeHostSockets?: readonly HostSocketGroup[];
  /** Share build caches between a repository's confined jobs (runner config `confinement.sharedCaches`); default none. */
  sharedCaches?: { dir: string };
  /** GOMEMLIMIT for confined jobs (runner config `confinement.goMemoryLimit`); default 75% of the runner's cgroup memory limit. */
  goMemoryLimit?: false | GoMemoryLimitSetting;
  /** The run's toolchain directories, which confined jobs read (docs/design-toolchains.md); default none. */
  toolchainDirs?: readonly string[];
}

/**
 * Serve built-in executor packages, each in its own executor process that sees
 * only the credentials, effect grant, and configuration the operator bound.
 * Sandboxed packages can read only their own package and dependencies; a
 * package declaring `isolation: "unrestricted"` runs with full user
 * permissions and requires `allowUnrestricted`.
 */
export function createBuiltinExecutorRunner(options: BuiltinExecutorRunnerOptions): Runner {
  if (options.packages.some((p) => p.manifest.isolation !== "unrestricted")) assertSandboxSupported();
  const claimed = new Map<string, string>();
  for (const { manifest, credentials, env, allowUnrestricted } of options.packages) {
    if (manifest.isolation === "unrestricted" && allowUnrestricted !== true) {
      throw new Error(
        `built-in package ${manifest.name} runs unrestricted; the operator must set allowUnrestricted`,
      );
    }
    for (const id of manifest.executorIds) {
      if (!id.startsWith(BUILTIN_EXECUTOR_NAMESPACE)) {
        throw new Error(`built-in package ${manifest.name} serves ${id} outside ${BUILTIN_EXECUTOR_NAMESPACE}*`);
      }
      const owner = claimed.get(id);
      if (owner !== undefined) {
        throw new Error(`executor ${id} is served by both ${owner} and ${manifest.name}`);
      }
      claimed.set(id, manifest.name);
    }
    for (const name of Object.keys(credentials ?? {})) {
      if (!(manifest.credentials ?? []).includes(name)) {
        throw new Error(`built-in package ${manifest.name} does not accept credential "${name}"`);
      }
    }
    for (const name of Object.keys(env ?? {})) {
      if (!(manifest.configEnv ?? []).includes(name)) {
        throw new Error(`built-in package ${manifest.name} does not accept configuration "${name}"`);
      }
    }
  }

  return options.packages.reduceRight<Runner>((fallback, pkg) => {
    const unrestricted = pkg.manifest.isolation === "unrestricted";
    // An unrestricted package runs commands, so it needs the user's PATH and HOME.
    const inherited: NodeJS.ProcessEnv = unrestricted ? { ...process.env } : {};
    for (const name of pkg.withoutEnv ?? []) delete inherited[name];
    const env: NodeJS.ProcessEnv = { ...inherited, ...pkg.env };
    if (process.env.NODE_EXTRA_CA_CERTS !== undefined) {
      env.NODE_EXTRA_CA_CERTS = process.env.NODE_EXTRA_CA_CERTS;
    }
    const timeoutMs = pkg.timeoutMs ?? options.timeoutMs;
    return createChildExecutorRunner({
      entryModule: pkg.manifest.entryModule,
      executorIds: [...pkg.manifest.executorIds],
      builtin: true,
      ...(options.managedProcessOnly === true ? { managedProcessOnly: true } : {}),
      sandbox: !unrestricted,
      sourceRoot: packageRootOf(pkg.manifest.entryModule),
      ...(pkg.manifest.ownState !== undefined ? { ownState: pkg.manifest.ownState } : {}),
      fallback,
      env,
      allowedEffects: pkg.allowedEffects ?? ["read"],
      ...(pkg.credentials !== undefined ? { credentials: pkg.credentials } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(pkg.maxTimeoutMs !== undefined ? { maxTimeoutMs: pkg.maxTimeoutMs } : {}),
      ...(options.stopGraceMs !== undefined ? { stopGraceMs: options.stopGraceMs } : {}),
      ...(options.workerModule !== undefined ? { workerModule: options.workerModule } : {}),
      ...(options.docker !== undefined ? { docker: options.docker } : {}),
      ...(options.exposeHostSockets !== undefined ? { exposeHostSockets: options.exposeHostSockets } : {}),
      ...(options.sharedCaches !== undefined ? { sharedCaches: options.sharedCaches } : {}),
      ...(options.goMemoryLimit !== undefined ? { goMemoryLimit: options.goMemoryLimit } : {}),
      ...(options.toolchainDirs !== undefined && options.toolchainDirs.length > 0 ? { toolchainDirs: options.toolchainDirs } : {}),
    });
  }, options.fallback);
}
