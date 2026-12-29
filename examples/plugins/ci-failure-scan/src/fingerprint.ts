// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { createHash } from "node:crypto";
import type { Excerpt } from "./extract.js";
import { TIMESTAMP } from "./scrub.js";
import type { ScanFailure } from "./model.js";

export type FailureKind = "test" | "build" | "lint" | "generate" | "timeout" | "infra";

/**
 * The signature of a failure: its first error line with what varies from run to run taken out (docs/design-ci-failure-graph.md
 * §3.3): timestamps, durations, hex ids, pointers, addresses and ports, temporary paths, UUIDs, run numbers, goroutine ids and line
 * numbers. Numbers that are part of the message (`expected 3, got 4`) stay: another count is another failure. At most 200 characters.
 */
export function normalizeSignature(line: string): string {
  let s = line.replace(TIMESTAMP, "").replace(/\u001b\[[0-9;]*m/g, "");
  s = s.replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, "<time>");
  s = s.replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, "<time>");
  s = s.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>");
  // Source locations first: a four- or five-digit line number is not a port.
  s = s.replace(/\b(\w+\.(?:go|proto|ya?ml|sh|ts|js|py|java|cc?|h)):\d+(?::\d+)?/g, "$1:<n>");
  s = s.replace(/\b0x[0-9a-fA-F]+\b/g, "<hex>");
  s = s.replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{8,}\b/g, "<hex>");
  s = s.replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d{2,5})?\b/g, "<addr>");
  s = s.replace(/\b(localhost|\[::1\]):\d{2,5}\b/g, "$1:<port>");
  s = s.replace(/:(\d{4,5})\b(?!\.\d)/g, ":<port>");
  s = s.replace(/(?:\/tmp|\/var\/folders|\/private\/var|\/home\/runner\/work\/_temp)[^\s"'`):,]*/g, "<tmp>");
  s = s.replace(/\/home\/runner\/work\/[^/\s]+\/[^/\s]+\//g, "");
  s = s.replace(/\bgoroutine \d+\b/g, "goroutine <n>");
  s = s.replace(/#\d+/g, "#<n>");
  s = s.replace(/\b\d+(?:\.\d+)?\s?(?:ns|µs|us|ms|s)\b/g, "<dur>");
  s = s.replace(/\s+/g, " ").trim();
  return s.length > 200 ? s.slice(0, 200) : s;
}

/** A step's own error line that is only its exit code says nothing about the failure. */
const generic = (line: string | null): boolean => line === null || /^Process completed with exit code \d+\.?$/.test(line);

const STARTUP = "(startup failure)";
const stepKind = (name: string): FailureKind | undefined => {
  if (/lint|vet|golangci/i.test(name)) return "lint";
  if (/generate|codegen|proto|check-generated|verify-gen/i.test(name)) return "generate";
  if (/build|compile|make\b/i.test(name)) return "build";
  if (/test|ginkgo|e2e|integration|benchmark/i.test(name)) return "test";
  return undefined;
};

/** The job's name without its matrix cell: `unit (ubuntu-latest, 1.22)` is the job `unit`. */
export const baseJobName = (name: string): string => name.replace(/\s*\([^)]*\)\s*$/, "").replace(/\s+/g, " ").trim().slice(0, 200);

export interface Classified {
  kind: FailureKind;
  unit: string;
  signature: string;
}

/** The kind, the unit and the signature of one failure from its job and its excerpt (never the matrix cell: it is an attribute). */
export function classify(failure: ScanFailure, excerpt: Excerpt): Classified {
  const s = excerpt.signals;
  const step = failure.failedStep ?? s.group ?? "";
  const infraStep = /^(Set up job|Initialize containers|Complete job|Post )/i.test(failure.failedStep ?? "");
  let kind: FailureKind;
  if (failure.conclusion === "startup_failure" || s.infra !== null || infraStep) kind = "infra";
  else if (failure.conclusion === "timed_out" || s.testTimeout) kind = "timeout";
  else if (s.goTest !== null || s.ginkgoSpec !== null) kind = "test";
  else kind = stepKind(step) ?? "build";

  let unit: string;
  if (kind === "infra") unit = failure.conclusion === "startup_failure" ? STARTUP : (failure.failedStep ?? baseJobName(failure.jobName));
  else if (kind === "test" || (kind === "timeout" && (s.goTest !== null || s.ginkgoSpec !== null))) unit = s.goTest ?? normalizeSignature(s.ginkgoSpec ?? "") ?? baseJobName(failure.jobName);
  else unit = failure.failedStep ?? s.group ?? baseJobName(failure.jobName);
  unit = unit.replace(/\s+/g, " ").trim().slice(0, 200) || baseJobName(failure.jobName);

  const lastLine = excerpt.text.split("\n").map((l) => l.trim()).filter((l) => l !== "" && l !== "[…]").at(-1) ?? "";
  const line =
    kind === "infra" ? (s.infra ?? s.firstError ?? lastLine)
    : kind === "test" ? (s.assertion ?? s.firstError ?? lastLine)
    : kind === "timeout" ? (s.firstError ?? s.assertion ?? "timed out")
    : (generic(s.firstError) ? s.toolError ?? s.assertion ?? lastLine : s.firstError ?? s.toolError ?? s.assertion ?? lastLine);
  return { kind, unit, signature: normalizeSignature(line) };
}

/** 12 hex characters of SHA-256 over `<kind>|<unit>|<signature>`. */
export const fingerprintOf = (c: Classified): string => createHash("sha256").update(`${c.kind}|${c.unit}|${c.signature}`).digest("hex").slice(0, 12);
