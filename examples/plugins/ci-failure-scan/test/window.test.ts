// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { candidateWindows, inWindow, instantMs, parseWindow, windowAt, windowOfRequest } from "../src/index.js";

const at = (iso: string): number => Date.parse(iso);

describe("windows", () => {
  it("are half-open UTC hours named by their start", () => {
    const w = windowAt(at("2026-12-28T14:00:00Z"));
    expect(w).toMatchObject({ key: "window:2026-12-28T14Z", name: "2026-12-28T14Z", start: "2026-12-28T14:00:00Z", end: "2026-12-28T15:00:00Z" });
    expect(inWindow(w, at("2026-12-28T14:00:00Z"))).toBe(true);
    expect(inWindow(w, at("2026-12-28T14:59:59.999Z"))).toBe(true);
    // A job completing at exactly the end belongs to the next window.
    expect(inWindow(w, at("2026-12-28T15:00:00Z"))).toBe(false);
    expect(inWindow(w, at("2026-12-28T13:59:59.999Z"))).toBe(false);
  });

  it("parse from a name, a key and a request, and refuse what is not a real hour", () => {
    expect(parseWindow("window:2026-12-28T14Z")?.startMs).toBe(at("2026-12-28T14:00:00Z"));
    expect(parseWindow("2026-12-28T14Z")?.key).toBe("window:2026-12-28T14Z");
    expect(parseWindow("2026-12-28T24Z")).toBeUndefined();
    expect(parseWindow("2026-02-30T10Z")).toBeUndefined();
    expect(parseWindow("yesterday")).toBeUndefined();
    expect(windowOfRequest("Scan CI failures for window:2026-12-28T14Z.")?.name).toBe("2026-12-28T14Z");
    expect(windowOfRequest("Scan CI failures")).toBeUndefined();
    expect(windowOfRequest(undefined)).toBeUndefined();
    expect(instantMs("2026-02-30T10:00:00Z")).toBeUndefined();
    expect(instantMs("2026-12-28T10:00:00+01:00")).toBeUndefined();
  });

  it("a tick offers the last full windows that have settled, oldest first", () => {
    // 15:06: the 14:00 window ended at 15:00, five minutes have passed.
    const names = candidateWindows(at("2026-12-28T15:06:00Z"), 3, 5).map((w) => w.name);
    expect(names).toEqual(["2026-12-28T12Z", "2026-12-28T13Z", "2026-12-28T14Z"]);
  });

  it("a window is not offered until its settle time has passed", () => {
    expect(candidateWindows(at("2026-12-28T15:04:59Z"), 3, 5).map((w) => w.name)).toEqual(["2026-12-28T11Z", "2026-12-28T12Z", "2026-12-28T13Z"]);
    expect(candidateWindows(at("2026-12-28T15:05:00Z"), 1, 5).map((w) => w.name)).toEqual(["2026-12-28T14Z"]);
  });

  it("after missed ticks only the last windows are offered: the cap, never a flood", () => {
    // The loop was down for two days; the next tick offers three windows, not 48.
    const names = candidateWindows(at("2026-12-30T09:30:00Z"), 3, 5).map((w) => w.name);
    expect(names).toEqual(["2026-12-30T06Z", "2026-12-30T07Z", "2026-12-30T08Z"]);
  });

  it("are exact across midnight, month and year ends", () => {
    expect(candidateWindows(at("2027-01-01T00:10:00Z"), 2, 5).map((w) => w.name)).toEqual(["2026-12-31T22Z", "2026-12-31T23Z"]);
  });

  it("a window every hour is offered once as the clock moves: the subject is the watermark", () => {
    const seen = new Set<string>();
    for (let h = 0; h < 48; h += 1) for (const w of candidateWindows(at("2026-12-28T00:10:00Z") + h * 3_600_000, 3, 5)) seen.add(w.key);
    // 48 ticks cover each hour once as a subject (the three-window overlap names the same keys again).
    expect(seen.size).toBe(48 + 2);
  });
});
