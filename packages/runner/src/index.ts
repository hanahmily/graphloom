// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

export type {
  ChildOperationPort,
  ExecutorDescriptor,
  ExecutorSourceOverride,
  JobConfinement,
  JobContext,
  JobEvidenceItem,
  JobResult,
  Runner,
} from "./types.js";
export {
  createScriptedRunner,
  type ScriptedJobHandler,
  type ScriptedRunnerOptions,
} from "./scripted.js";
export {
  assertNoBuiltinShadowing,
  BUILTIN_EXECUTOR_NAMESPACE,
  createRegistryRunner,
  createTrustedInProcessRunner,
  createChildExecutorRunner,
  describeExecutorModule,
  type DescribedExecutor,
  type TrustedInProcessRunnerOptions,
  type ChildExecutorRunnerOptions,
  type RegistryRunnerOptions,
} from "./registry.js";
export { digestExecutorSource } from "./digest.js";
export {
  DOCKER_RUN_MODULE,
  RUN_LABEL,
  containerIdentity,
  daemonIsRootless,
  dockerImageProblem,
  ensureDockerImage,
  type ImageOutcome,
  dockerRunArgs,
  killContainers,
  removeRunContainers,
  drainRunContainers,
  withDockerConfinement,
  type DockerRunOptions,
  type DockerRunSpec,
  containerMemory,
  containerOomReason,
  dockerSizeBytes,
  type DockerRunEnd,
  type DockerSandboxOptions,
} from "./sandbox-docker.js";
export { agentExecutables, resolveOwnStateDirs } from "./registry.js";
export { assertSandboxSupported, packageClosure, packageRootOf } from "./sandbox.js";
export { HOST_SOCKET_GROUPS, hostSocketMasks, hostSocketPaths, type HostSocketGroup, type HostSocketPaths } from "./host-sockets.js";
export { cgroupMemoryLimit, goMemoryLimitValue, DEFAULT_GO_MEMORY_FRACTION, GO_MEMORY_LIMIT, type GoMemoryLimitSetting } from "./go-memory-limit.js";
export { sharedCacheDirFor, SHARED_CACHE_DIRS, confineWorker, confinementUnsupported, expandHome, hasPrivateTmp, operatorGoSettings, type BwrapSandbox, type ConfinedWorker, type OperatorGo } from "./confine.js";
export {
  createBuiltinExecutorRunner,
  type BuiltinExecutorPackage,
  type BuiltinExecutorRunnerOptions,
} from "./builtin.js";
export {
  JOB_MARKER_ENV,
  LAUNCH_CGROUP_ENV,
  launchMemoryPressure,
  type LaunchMemoryPressure,
  openJobContainment,
  sweepJobLeftovers,
  usableLaunchCgroup,
  type JobContainment,
  type JobContainmentEnd,
} from "./job-containment.js";
