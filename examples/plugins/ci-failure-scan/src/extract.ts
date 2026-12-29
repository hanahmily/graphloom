// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { LOG_AFTER_LINES, LOG_BEFORE_LINES } from "./constants.js";
import { SCRUBBED, TIMESTAMP, scrubText } from "./scrub.js";

/**
 * The failing piece of a job log, and what the log says about the failure (docs/design-ci-failure-graph.md §3.2). Pure: it
 * works on the bounded view `graphloom.github/get-job-log` returns (the whole log, or its head, its tail and windows around
 * the first error lines), never on GitHub.
 */

export interface LogView {
  expired: boolean;
  truncated: boolean;
  totalBytes: number;
  lines: { n: number; text: string }[];
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** The lines the executor returned, numbered, from its `get-job-log` output (undefined when the output is not one). */
export function logViewOf(github: unknown): LogView | undefined {
  if (!isObject(github) || typeof github["expired"] !== "boolean") return undefined;
  const lines: { n: number; text: string }[] = [];
  const add = (start: unknown, text: unknown): void => {
    if (typeof start !== "number" || typeof text !== "string") return;
    text.split("\n").forEach((t, i) => lines.push({ n: start + i, text: t.replace(/\r$/, "") }));
  };
  if (typeof github["text"] === "string") add(1, github["text"]);
  else {
    for (const seg of [github["head"], ...(Array.isArray(github["windows"]) ? github["windows"] : []), github["tail"]]) {
      if (isObject(seg)) add(seg["startLine"], seg["text"]);
    }
  }
  lines.sort((a, b) => a.n - b.n);
  const unique = lines.filter((l, i) => i === 0 || l.n !== lines[i - 1]!.n);
  return { expired: github["expired"] === true, truncated: github["truncated"] === true, totalBytes: typeof github["totalBytes"] === "number" ? github["totalBytes"] : 0, lines: unique };
}

const strip = (text: string): string => text.replace(TIMESTAMP, "").replace(/\u001b\[[0-9;]*m/g, "");

const ERROR = /##\[error\]/;
const GO_MARKER = /^\s*--- FAIL:|\[FAIL\]|^panic:|^FAIL\t|level=fatal|^FATAL\b/;

/** What a log says, found in the lines in view; the fingerprint is made of these (cluster.ts). */
export interface Signals {
  /** The text of the first `##[error]` line, without the marker. */
  firstError: string | null;
  /** A Go test that failed: `TestX` from the first `--- FAIL:`. */
  goTest: string | null;
  /** A Ginkgo spec that failed: the text of the first `[FAIL]` line. */
  ginkgoSpec: string | null;
  /** The first line after the failure marker that says why (an assertion, a panic message). */
  assertion: string | null;
  /** The log says the test binary timed out (`panic: test timed out`). */
  testTimeout: boolean;
  /** The first line that matched an infrastructure pattern, by pattern name. */
  infra: string | null;
  /** The first compiler, linter or tool diagnostic (`file.go:88:2: message`) when the step's own error line is only an exit code. */
  toolError: string | null;
  /** The step's group header (`Run make lint`) before the first error. */
  group: string | null;
}

/** Patterns that say the failure is the platform's, never the code's: the runner, a download, a registry (design §3.3). */
const INFRA: { name: string; pattern: RegExp }[] = [
  { name: "runner-lost", pattern: /The runner has received a shutdown signal|lost communication with the server|The hosted runner encountered an error|runner .* has been (?:removed|deleted)/i },
  { name: "action-download", pattern: /Unable to resolve action|Failed to download action|Unable to download|Could not resolve action/i },
  { name: "rate-limit", pattern: /toomanyrequests|429 Too Many Requests|rate limit exceeded|API rate limit/i },
  { name: "disk-full", pattern: /No space left on device/i },
  { name: "network", pattern: /(?:Temporary failure in name resolution|Could not resolve host|TLS handshake timeout|connection reset by peer).*(?:registry|proxy|github\.com|docker\.io|ghcr\.io|download)/i },
  { name: "checkout", pattern: /fatal: unable to access 'https:\/\/github\.com|RPC failed; curl|early EOF.*fetch-pack/i },
];

const LOCATION_ONLY = /^[\w./-]+\.go:\d+(?::\d+)?:?$/;
const METADATA = /^(?:Error Trace|Test|Messages?):/;

/**
 * The assertion message of a block of output lines: the first line that is not a bare source location or trace metadata (testify
 * prints `store_test.go:123:` then `Error Trace:`, `Error:`, `Test:`), and when that line only names the kind of failure
 * (`Not equal:`), the lines that follow it (the expected and actual values).
 */
function assertionOf(lines: readonly string[]): string | null {
  const kept = lines.map((t) => t.trim()).filter((t) => t !== "" && !LOCATION_ONLY.test(t) && !METADATA.test(t));
  if (kept.length === 0) return null;
  const first = kept[0]!.replace(/^Error:\s*/, "");
  return first === "" || first.endsWith(":") ? [first, ...kept.slice(1, 3)].filter((t) => t !== "").join(" ") : first;
}

const TEST_NAME = /--- FAIL: ([A-Za-z0-9_\/.#-]+)/;

export function signalsOf(view: LogView): Signals {
  // Scrubbed before any signal is taken from it: a signal is copied into a persisted cluster signature, so a secret the executor's
  // own scrub missed (an escape sequence inside a token, say) must not survive in it.
  const texts = scrubText(view.lines.map((l) => strip(l.text)).join("\n")).split("\n");
  const find = (re: RegExp): number => texts.findIndex((t) => re.test(t));
  const errAt = find(ERROR);
  const failAt = find(/^\s*--- FAIL:/);
  const ginkgoAt = find(/\[FAIL\]/);
  const panicAt = find(/^panic:/);
  const first = [errAt, failAt, ginkgoAt, panicAt].filter((i) => i >= 0).sort((a, b) => a - b)[0] ?? -1;
  const marker = failAt >= 0 ? failAt : ginkgoAt >= 0 ? ginkgoAt : panicAt;
  let assertion: string | null = null;
  if (marker >= 0) {
    const from = marker === ginkgoAt && find(/\[FAILED\]/) >= 0 ? find(/\[FAILED\]/) : marker;
    // The lines after the marker, until a line that belongs to what comes next (another test, the summary).
    const after: string[] = [];
    for (let i = from + 1; i < Math.min(texts.length, from + 12); i += 1) {
      const t = texts[i]!.trim();
      if (/^---|^===|^\[(?:FAIL|PASS)\]|^FAIL\b|^PASS\b|^ok\b|^Ran \d+ of|^panic:/.test(t)) break;
      after.push(texts[i]!);
    }
    // A panic's message is its own line; the lines after it are the goroutine's stack.
    assertion = marker === panicAt ? texts[marker]!.trim() : assertionOf(after);
    // `go test -v` prints a test's diagnostics between its `=== RUN` line and its `--- FAIL:` line: the indented lines just before the
    // marker, when none follow it (a following line may belong to the next test).
    if (marker === failAt && (assertion === null || !/^\s/.test(texts[marker + 1] ?? ""))) {
      let begin = marker;
      while (begin > 0 && /^\s+\S/.test(texts[begin - 1]!)) begin -= 1;
      assertion = assertionOf(texts.slice(begin, marker)) ?? assertion;
    }
    if (assertion === null && marker === panicAt) assertion = texts[marker]!.trim();
  }
  const toolAt = find(/^\s*[\w./-]+\.(?:go|proto|ya?ml|sh|ts|js|py|java):\d+(?::\d+)?:\s+\S/);
  let group: string | null = null;
  if (first >= 0) for (let i = first; i >= 0; i -= 1) if (/##\[group\]/.test(texts[i]!)) { group = texts[i]!.replace(/.*##\[group\]/, "").trim(); break; }
  let infra: string | null = null;
  for (const t of texts) {
    const hit = INFRA.find((p) => p.pattern.test(t));
    if (hit !== undefined) { infra = hit.name; break; }
  }
  return {
    firstError: errAt >= 0 ? texts[errAt]!.replace(/.*##\[error\]/, "").trim().slice(0, 400) : null,
    goTest: failAt >= 0 ? TEST_NAME.exec(texts[failAt]!)?.[1] ?? null : null,
    ginkgoSpec: ginkgoAt >= 0 ? texts[ginkgoAt]!.replace(/^.*\[FAIL\]\s*/, "").trim().slice(0, 400) : null,
    assertion: assertion === null ? null : assertion.slice(0, 400),
    testTimeout: texts.some((t) => /panic: test timed out|context deadline exceeded \(Client\.Timeout|timed out after/i.test(t)),
    infra,
    toolError: toolAt >= 0 && !/^\s*---/.test(texts[toolAt]!) ? texts[toolAt]!.trim().slice(0, 400) : null,
    group,
  };
}

const bytes = (s: string): number => Buffer.byteLength(s, "utf8");

interface Preset { before: number; after: number; tail: number }
const PRESETS: Preset[] = [
  { before: LOG_BEFORE_LINES, after: LOG_AFTER_LINES, tail: 30 },
  { before: 20, after: 12, tail: 20 },
  { before: 10, after: 8, tail: 12 },
  { before: 4, after: 4, tail: 6 },
  { before: 1, after: 2, tail: 3 },
];

function compose(view: LogView, p: Preset): string {
  const lines = view.lines;
  if (lines.length === 0) return "";
  const texts = lines.map((l) => strip(l.text));
  const anchors = [texts.findIndex((t) => ERROR.test(t)), texts.findIndex((t) => GO_MARKER.test(t))].filter((i) => i >= 0);
  const wanted: [number, number][] = [...new Set(anchors)].map((a) => [Math.max(0, a - p.before), Math.min(lines.length - 1, a + p.after)]);
  wanted.push([Math.max(0, lines.length - p.tail), lines.length - 1]);
  wanted.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const r of wanted) {
    const last = merged.at(-1);
    if (last !== undefined && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  // The step's group header, when the first range does not already show it.
  const firstAnchor = anchors.length === 0 ? -1 : Math.min(...anchors);
  let header = -1;
  if (firstAnchor >= 0) for (let i = firstAnchor; i >= 0; i -= 1) if (/##\[group\]/.test(texts[i]!)) { header = i; break; }
  const out: string[] = [];
  if (header >= 0 && !merged.some((r) => header >= r[0] && header <= r[1])) out.push(texts[header]!, "[…]");
  let prev: { index: number; n: number } | undefined;
  for (const [a, b] of merged) {
    if (prev !== undefined && (lines[a]!.n !== prev.n + 1)) out.push("[…]");
    for (let i = a; i <= b; i += 1) out.push(texts[i]!);
    prev = { index: b, n: lines[b]!.n };
  }
  return out.join("\n");
}

export interface Excerpt {
  jobId: number;
  expired: boolean;
  /** The log was longer than the view the read returned. */
  truncated: boolean;
  logBytes: number;
  /** The failing piece: around the first error and failure markers, and the last lines; scrubbed, within the bound. */
  text: string;
  bytes: number;
  signals: Signals;
}

/** The excerpt of one job from its log read, at most `maxBytes` bytes after scrubbing. */
export function buildExcerpt(jobId: number, view: LogView, maxBytes: number): Excerpt {
  const signals = view.expired ? { firstError: null, goTest: null, ginkgoSpec: null, assertion: null, testTimeout: false, infra: null, toolError: null, group: null } : signalsOf(view);
  let text = "";
  if (!view.expired) {
    for (const preset of PRESETS) {
      text = scrubText(compose(view, preset)).trim();
      if (bytes(text) <= maxBytes) break;
    }
    if (bytes(text) > maxBytes) {
      let cut = text.slice(0, maxBytes);
      while (bytes(cut) > maxBytes - 4) cut = cut.slice(0, Math.floor(cut.length * 0.9));
      text = `${cut}…`;
    }
  }
  return { jobId, expired: view.expired, truncated: view.truncated, logBytes: view.totalBytes, text, bytes: bytes(text), signals };
}

/** A placeholder for a failure that has no log to read (a run that failed to start). */
export const noLogExcerpt = (jobId: number, why: string): Excerpt => ({
  jobId,
  expired: false,
  truncated: false,
  logBytes: 0,
  text: why,
  bytes: bytes(why),
  signals: { firstError: null, goTest: null, ginkgoSpec: null, assertion: null, testTimeout: false, infra: why.includes("startup") ? "startup-failure" : null, toolError: null, group: null },
});

export { SCRUBBED };
