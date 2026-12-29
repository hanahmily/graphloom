// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The bounded view of one job's log that `graphloom.github/get-job-log` returns (docs/design-ci-failure-graph.md §5.3):
 * pure, line by line, so the executor never holds the log. Lines are scrubbed of secret shapes as they pass, and the view
 * is the head, the tail and a few windows around error markers, or the whole log when it fits.
 */

export const DEFAULT_LOG_BYTES = 256 * 1024;
export const MAX_LOG_BYTES = 1024 * 1024;
/** The most bytes of a log the executor reads before it stops and says so (`scanTruncated`). */
export const MAX_SCAN_BYTES = 32 * 1024 * 1024;
export const DEFAULT_ERROR_WINDOWS = 5;
export const MAX_ERROR_WINDOWS = 20;
export const DEFAULT_BEFORE_LINES = 40;
export const DEFAULT_AFTER_LINES = 20;
export const MAX_CONTEXT_LINES = 200;
/** A longer line is cut here, saying so. */
export const MAX_LINE_CHARS = 2_000;

const TIMESTAMP = /^﻿?\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?/;

/** The first error of a step or a test, as GitHub, Go and Ginkgo print them (after the log's timestamp). */
const MARKER = /##\[error\]|^--- FAIL:|^\s*--- FAIL:|\[FAIL\]|^panic:|^FAIL\t|level=fatal|^FAIL$/;

const TOKEN_SHAPES: RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bnpm_[A-Za-z0-9]{30,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/g,
];
const AUTHORIZATION = /\bAuthorization\s*[:=].*$/i;
const SECRET_KEY = /\b[A-Za-z0-9_.-]*(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|SESSION)[A-Za-z0-9_.-]*\s*[:=]\s*\S.*$/i;
/** An environment dump line: `NAME=value` from `env`, `printenv` or a `set -x` trace of an assignment. */
const ENV_LINE = /^\s*(?:\++ )?(?:export )?[A-Z_][A-Z0-9_]*=\S/;
const KEY_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const KEY_END = /-----END [A-Z ]*PRIVATE KEY-----/;

export const SCRUBBED = "[scrubbed]";

/** Scrubs one line at a time; a private key block spans lines, so it keeps that state. */
export class LineScrubber {
  private inKey = false;

  scrub(line: string): string {
    const stamp = TIMESTAMP.exec(line)?.[0] ?? "";
    let body = line.slice(stamp.length);
    if (this.inKey) {
      if (KEY_END.test(body)) this.inKey = false;
      return `${stamp}${SCRUBBED}`;
    }
    if (KEY_BEGIN.test(body)) {
      this.inKey = !KEY_END.test(body);
      return `${stamp}${SCRUBBED}`;
    }
    if (ENV_LINE.test(body)) return `${stamp}${SCRUBBED}`;
    body = body.replace(AUTHORIZATION, `Authorization: ${SCRUBBED}`);
    body = body.replace(SECRET_KEY, SCRUBBED);
    for (const shape of TOKEN_SHAPES) body = body.replace(shape, (m) => (m.includes("://") ? `${m.slice(0, m.indexOf("://") + 3)}${SCRUBBED}@` : SCRUBBED));
    return `${stamp}${body}`;
  }
}

/** Scrub a whole text (tests, and any caller with a string in hand). */
export function scrubLogText(text: string): string {
  const scrubber = new LineScrubber();
  return text.split("\n").map((l) => scrubber.scrub(l)).join("\n");
}

export interface LogLimits {
  maxBytes: number;
  errorWindows: number;
  beforeLines: number;
  afterLines: number;
}

export interface LogSegment {
  startLine: number;
  endLine: number;
  /** The window was closed early at its byte share. */
  cut?: boolean;
  text: string;
}

export interface LogView {
  totalBytes: number;
  totalLines: number;
  /** Lines cut to the line bound or at the stream's: every line is here, but not every character, and the read is `truncated`. */
  linesCut: number;
  /** The whole log is returned in `text`; `head`, `tail` and `windows` are then empty. */
  whole: boolean;
  text?: string;
  head: LogSegment | null;
  tail: LogSegment | null;
  windows: LogSegment[];
  /** Marker lines seen, whether or not a window was kept for each. */
  markers: number;
  /** Markers that got no window because `errorWindows` were already kept. */
  markersWithoutWindow: number;
}

interface Line {
  n: number;
  text: string;
}

const bytes = (s: string): number => Buffer.byteLength(s, "utf8") + 1;

/** The text cut, saying so, until it takes at most `budget` bytes (a segment never exceeds its share, whatever one line is). */
function fit(text: string, budget: number): string {
  if (bytes(text) <= budget) return text;
  let cut = text;
  while (cut.length > 0 && bytes(`${cut}…`) > budget) cut = cut.slice(0, Math.floor(cut.length * 0.8));
  return cut.length === 0 ? "" : `${cut}…`;
}

/** Collects the bounded view of a log as its lines arrive. */
export class LogCollector {
  private readonly scrubber = new LineScrubber();
  private readonly headBytes: number;
  private readonly tailBytes: number;
  private readonly windowBytes: number;
  private n = 0;
  private total = 0;
  private retained = 0;
  private linesCut = 0;
  private all: Line[] | undefined = [];
  private readonly head: Line[] = [];
  private headUsed = 0;
  private headOpen = true;
  private readonly tail: Line[] = [];
  private tailUsed = 0;
  private readonly before: Line[] = [];
  private readonly windows: { lines: Line[]; used: number; cut: boolean }[] = [];
  private open: { lines: Line[]; used: number; cut: boolean; remaining: number } | undefined;
  private lastWindowEnd = 0;
  private markers = 0;
  private skipped = 0;

  constructor(private readonly limits: LogLimits) {
    this.headBytes = Math.floor(limits.maxBytes / 8);
    this.tailBytes = Math.floor((limits.maxBytes * 3) / 8);
    this.windowBytes = Math.floor(limits.maxBytes / 2 / Math.max(1, limits.errorWindows));
  }

  /** `cut`: the stream already cut this line at its own bound. */
  push(raw: string, cut = false): void {
    let text = this.scrubber.scrub(raw);
    this.total += bytes(raw);
    if (cut || text.length > MAX_LINE_CHARS) {
      this.linesCut += 1;
      text = `${text.slice(0, MAX_LINE_CHARS)}[line cut]`;
    }
    this.n += 1;
    const line: Line = { n: this.n, text };
    const size = bytes(text);
    this.retained += size;

    if (this.all !== undefined) {
      if (this.retained > this.limits.maxBytes) this.all = undefined;
      else this.all.push(line);
    }
    if (this.headOpen) {
      if (this.headUsed + size <= this.headBytes) {
        this.head.push(line);
        this.headUsed += size;
      } else this.headOpen = false;
    }
    const tailLine = size > this.tailBytes ? { n: line.n, text: fit(text, this.tailBytes) } : line;
    this.tail.push(tailLine);
    this.tailUsed += bytes(tailLine.text);
    while (this.tailUsed > this.tailBytes && this.tail.length > 1) this.tailUsed -= bytes(this.tail.shift()!.text);

    const isMarker = MARKER.test(text.replace(TIMESTAMP, ""));
    if (isMarker) this.markers += 1;
    let starts = isMarker;
    if (this.open !== undefined) {
      const fitted = this.append(this.open, line);
      this.open.remaining = isMarker ? this.limits.afterLines : this.open.remaining - 1;
      if (this.open.remaining <= 0 || this.open.cut) this.close();
      // A marker the full window could not take gets a window of its own, when one is left.
      starts = isMarker && !fitted;
    }
    if (starts && this.open === undefined) {
      if (this.windows.length >= this.limits.errorWindows) this.skipped += 1;
      else {
        // The marker first: it takes its place in the window's share, and the nearest context fills what is left.
        const marker = { n: line.n, text: fit(text, this.windowBytes) };
        const start = { lines: [] as Line[], used: bytes(marker.text), cut: false, remaining: this.limits.afterLines };
        const context: Line[] = [];
        for (let i = this.before.length - 1; i >= 0; i--) {
          const b = this.before[i]!;
          if (b.n <= this.lastWindowEnd || start.used + bytes(b.text) > this.windowBytes) break;
          context.unshift(b);
          start.used += bytes(b.text);
        }
        start.lines.push(...context, marker);
        this.open = start;
        if (start.remaining <= 0) this.close();
      }
    }
    this.before.push(line);
    if (this.before.length > this.limits.beforeLines) this.before.shift();
  }

  private append(window: { lines: Line[]; used: number; cut: boolean }, line: Line): boolean {
    const size = bytes(line.text);
    if (window.used + size > this.windowBytes && window.lines.length > 0) {
      window.cut = true;
      return false;
    }
    window.lines.push(line);
    window.used += size;
    return true;
  }

  private close(): void {
    const w = this.open!;
    this.windows.push({ lines: w.lines, used: w.used, cut: w.cut });
    this.lastWindowEnd = w.lines.at(-1)?.n ?? this.lastWindowEnd;
    this.open = undefined;
  }

  finish(): LogView {
    if (this.open !== undefined) this.close();
    const join = (lines: Line[]): string => lines.map((l) => l.text).join("\n");
    if (this.all !== undefined) {
      return { totalBytes: this.total, totalLines: this.n, linesCut: this.linesCut, whole: true, text: join(this.all), head: null, tail: null, windows: [], markers: this.markers, markersWithoutWindow: 0 };
    }
    const headEnd = this.head.at(-1)?.n ?? 0;
    const tailStart = this.tail[0]?.n ?? this.n + 1;
    const segment = (lines: Line[], cut?: boolean): LogSegment | null =>
      lines.length === 0 ? null : { startLine: lines[0]!.n, endLine: lines.at(-1)!.n, ...(cut === true ? { cut: true } : {}), text: join(lines) };
    const windows: LogSegment[] = [];
    for (const w of this.windows) {
      // What the head or the tail already shows is not repeated.
      const lines = w.lines.filter((l) => l.n > headEnd && l.n < tailStart);
      const seg = segment(lines, w.cut);
      if (seg !== null) windows.push(seg);
    }
    return {
      totalBytes: this.total,
      totalLines: this.n,
      linesCut: this.linesCut,
      whole: false,
      head: segment(this.head),
      tail: segment(this.tail.filter((l) => l.n > headEnd)),
      windows,
      markers: this.markers,
      markersWithoutWindow: this.skipped,
    };
  }
}
