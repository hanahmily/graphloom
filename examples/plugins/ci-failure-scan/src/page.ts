// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { EvidenceRecord } from "@graphloom/sdk";
import { PUBLISH_REPORT, SUMMARIZE_STAGE } from "./constants.js";
import { isObject } from "./evidence.js";
import type { Profile } from "./profile.js";
import { scrubText } from "./scrub.js";
import type { Summary } from "./summary.js";
import type { Window } from "./window.js";

/** The page of one UTC day (design §4): the headlines of the day's earlier scans from the ledger, and this scan's clusters in full. */

const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const link = (url: string | null, text: string): string => (url !== null && /^https:\/\/github\.com\/[A-Za-z0-9_.\/-]+$/.test(url) ? `<a href="${esc(url)}">${esc(text)}</a>` : esc(text));

export const MAX_PAGE_BYTES = 150_000;

export function renderPage(profile: Profile, w: Window, summary: Summary, earlier: ReadonlyMap<string, string>): string {
  const day = w.name.slice(0, 10);
  const rows = [...earlier.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, text]) => `<li><code>${esc(name)}</code> ${esc(text)}</li>`);
  rows.push(`<li><code>${esc(w.name)}</code> ${esc(summary.headline)} (this scan)</li>`);
  const clusters = summary.clusters.map((c) => {
    const recurrence = c.recurrence === null ? "new" : c.recurrence === "unknown" ? "recurrence unknown (the history was truncated)" : `recurring: ${c.recurrence.priorWindows} earlier window(s), ${c.recurrence.priorFailures} failure(s), first ${c.recurrence.firstWindow}`;
    const jobs = c.jobs.map((j) => `<li>${link(j.url, `${j.name} (run ${j.runId}, attempt ${j.attempt})`)}</li>`).join("");
    return [
      `<section id="c-${esc(c.fingerprint)}"><h3><code>${esc(c.fingerprint)}</code> ${esc(c.kind)}: ${esc(c.unit)}</h3>`,
      `<p>${esc(c.class)}, owner ${esc(c.owner)} (${esc(c.ownerReason)}), ${c.failures} failure(s) in ${c.runs} run(s), ${esc(recurrence)}</p>`,
      `<p>Signature: <code>${esc(c.signature)}</code></p>`,
      c.excerpt.length > 0 ? `<pre>${esc(c.excerpt.join("\n"))}</pre>` : "",
      `<ul>${jobs}</ul></section>`,
    ].join("\n");
  });
  const notes = summary.notes.map((n) => `<li>${esc(n)}</li>`).join("");
  const html = [
    "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">",
    `<title>CI failures ${esc(profile.project)} ${esc(day)}</title></head><body>`,
    `<h1>CI failures of ${esc(profile.project)}, ${esc(day)} (UTC)</h1>`,
    `<h2>Scans of the day</h2><ul>${rows.join("")}</ul>`,
    `<h2>This scan: ${esc(w.name)}</h2>`,
    notes !== "" ? `<ul>${notes}</ul>` : "",
    ...clusters,
    "</body></html>",
  ].join("\n");
  return scrubText(html);
}

export type PagePlan = { state: "publish"; input: Record<string, unknown>; path: string } | { state: "skip"; reason: string };

/** The directory of a day's page: `ci/<owner>/<repo>/<yyyy-mm-dd>`, in the characters a Pages path may hold. */
export const pagePath = (profile: Profile, w: Window): string => {
  const part = (v: string): string => v.toLowerCase().replace(/[^a-z0-9._-]/g, "-").replace(/^\.+/, "") || "x";
  return `ci/${part(profile.owner)}/${part(profile.repo)}/${w.name.slice(0, 10)}`;
};

export function planPage(profile: Profile, w: Window, summary: Summary, earlier: ReadonlyMap<string, string>): PagePlan {
  if (profile.report.repo === null) return { state: "skip", reason: "no pages repository" };
  const html = renderPage(profile, w, summary, earlier);
  const bytes = Buffer.byteLength(html, "utf8");
  if (bytes > MAX_PAGE_BYTES) return { state: "skip", reason: `the page is ${bytes} bytes, more than ${MAX_PAGE_BYTES}` };
  const [owner, repo] = profile.report.repo.split("/") as [string, string];
  const path = pagePath(profile, w);
  return {
    state: "publish",
    path,
    input: {
      owner,
      repo,
      ...(profile.report.branch !== null ? { branch: profile.report.branch } : {}),
      path,
      files: [{ name: "index.html", contentBase64: Buffer.from(html, "utf8").toString("base64") }],
      keep: profile.report.keep,
      ...(profile.report.pagesBaseUrl !== null ? { pagesBaseUrl: profile.report.pagesBaseUrl } : {}),
      idempotencyKey: `ci-${w.name}`,
    },
  };
}

export type PageStatus = { state: "none" } | { state: "published"; url: string | null } | { state: "failed"; attempts: number; reason: string };

/** What the evidence says of publishing this window's page: the newest publication that settled, or the failed attempts. */
export function pageStatus(evidence: readonly EvidenceRecord[], w: Window): PageStatus {
  const attempted = new Set<string>();
  let attempts = 0;
  let reason = "";
  for (const e of evidence) {
    if (!isObject(e.payload)) continue;
    const producer = e.payload["producer"];
    if (!isObject(producer) || producer["executorId"] !== PUBLISH_REPORT.id || producer["stageId"] !== SUMMARIZE_STAGE) continue;
    const failure = e.payload["executorFailure"];
    const github = e.payload["github"];
    if (isObject(github) && (github["outcome"] === "published" || github["outcome"] === "unchanged")) {
      const urls = isObject(github["urls"]) ? Object.values(github["urls"]).filter((u): u is string => typeof u === "string") : [];
      return { state: "published", url: urls[0] ?? null };
    }
    // A failed publication is recorded twice (the executor's answer and the controller's failure): one attempt per operation.
    const operation = typeof producer["operationId"] === "string" ? producer["operationId"] : undefined;
    if (operation === undefined || !attempted.has(operation)) attempts += 1;
    if (operation !== undefined) attempted.add(operation);
    reason = isObject(failure) ? String(failure["summary"]) : isObject(github) ? `the executor answered ${String(github["outcome"])}` : "no answer";
  }
  void w;
  return attempts === 0 ? { state: "none" } : { state: "failed", attempts, reason };
}
