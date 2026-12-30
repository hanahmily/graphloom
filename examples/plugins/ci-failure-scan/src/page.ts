// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { EvidenceRecord } from "@graphloom/sdk";
import { PUBLISH_REPORT, SUMMARIZE_STAGE } from "./constants.js";
import { isObject } from "./evidence.js";
import type { Profile } from "./profile.js";
import { scrubText } from "./scrub.js";
import type { Analysis } from "./analyze.js";
import type { Summary } from "./summary.js";
import type { Window } from "./window.js";

/** The page of one UTC day (design §4): the headlines of the day's earlier scans from the ledger, and this scan's clusters in full. */

const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const link = (url: string | null, text: string): string => (url !== null && /^https:\/\/github\.com\/[A-Za-z0-9_.\/-]+$/.test(url) ? `<a href="${esc(url)}">${esc(text)}</a>` : esc(text));

export const MAX_PAGE_BYTES = 150_000;

const PULL_WORDS: Record<string, string> = { yes: "YES: the pull request's own change introduced it (a lead: it rests on the changed files and the code, not on the diff)", no: "NO: it comes from the base branch, a flaky test or the infrastructure (a lead: it rests on the cited evidence, not on a comparison run)", unknown: "unknown: the analysis could not tell", unverified: "unverified: the agent answered but its evidence does not hold" };

/** The page's analysis section: one block per cluster Analyze took, with the answer to whether a pull request introduced its failure. */
export function renderAnalyses(summary: Summary, analyses: readonly Analysis[]): string {
  const blocks = analyses
    .filter((a) => a.status !== "refused")
    .map((a) => {
      const c = summary.clusters.find((x) => x.fingerprint === a.fingerprint);
      const head = `<h3><a href="#c-${esc(a.fingerprint)}"><code>${esc(a.fingerprint)}</code></a>${c !== undefined ? ` ${esc(c.kind)}: ${esc(c.unit)}` : ""}</h3>`;
      if (a.status === "failed") return `<section>${head}<p>The analysis failed: ${esc(a.reason ?? "")}</p></section>`;
      const pulls = a.pulls !== undefined && a.pulls.length > 0 ? ` (pull request ${a.pulls.map((n) => `#${n}`).join(", ")})` : "";
      return [
        "<section>",
        head,
        `<p>${esc(a.owner === "author" ? "Owned by a pull request" : "Owned by the repository")}${esc(pulls)}. Root cause (${esc(a.verdict ?? "")}): ${esc(a.rootCause ?? "")}</p>`,
        a.introducedByPull !== undefined ? `<p><strong>Introduced by the pull request's own change?</strong> ${esc(PULL_WORDS[a.introducedByPull] ?? a.introducedByPull)}${a.pullStatement !== undefined && a.pullStatement !== "" ? `. ${esc(a.pullStatement)}` : ""}${a.changedFiles === 0 ? " (the pull request's changed files were not available)" : ""}</p>` : "",
        a.pullProblems !== undefined && a.pullProblems.length > 0 ? `<p>Open problems with that answer: ${esc(a.pullProblems.join("; "))}</p>` : "",
        a.problems !== undefined && a.problems.length > 0 ? `<p>Open problems with the cause: ${esc(a.problems.join("; "))}</p>` : "",
        a.proposedChange !== undefined && a.proposedChange !== "" ? `<p>${esc(a.owner === "author" ? "What the author should change" : "Proposed change")}: ${esc(a.proposedChange)}</p>` : "",
        "</section>",
      ].join("\n");
    });
  return blocks.length === 0 ? "" : `<h2>Analysis</h2>\n${blocks.join("\n")}`;
}

/** The analysis file published beside the day's page: it stays when a later scan of the day rewrites `index.html`. */
export const analysisFileName = (w: Window): string => `analysis-${w.name.toLowerCase()}.html`;

export function renderPage(profile: Profile, w: Window, summary: Summary, earlier: ReadonlyMap<string, string>, analyses: readonly Analysis[] = [], analysisFile = true): string {
  const day = w.name.slice(0, 10);
  const rows = [...earlier.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, text]) => `<li><code>${esc(name)}</code> ${esc(text)}</li>`);
  const analysisSection = renderAnalyses(summary, analyses);
  rows.push(`<li><code>${esc(w.name)}</code> ${esc(summary.headline)} (this scan${analysisSection !== "" && analysisFile ? `; <a href="${esc(analysisFileName(w))}">analysis</a>` : ""})</li>`);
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
    analysisSection,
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

/**
 * The day's page. With `analyses` (the second publication, after Analyze) the page carries the analysis section and a file beside
 * it, `analysis-<window>.html`, holds the section alone, so a later scan of the day that rewrites `index.html` does not take it away.
 */
export function planPage(profile: Profile, w: Window, summary: Summary, earlier: ReadonlyMap<string, string>, analyses?: readonly Analysis[]): PagePlan {
  if (profile.report.repo === null) return { state: "skip", reason: "no pages repository" };
  const section = analyses === undefined ? "" : renderAnalyses(summary, analyses);
  const fullHtml = section === "" ? undefined : scrubText(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>CI failure analysis ${esc(profile.project)} ${esc(w.name)}</title></head><body>\n<h1>CI failure analysis of ${esc(profile.project)}, ${esc(w.name)}</h1>\n${section}\n</body></html>`);
  // The file beside the page is published (and linked) only when it fits.
  const analysisHtml = fullHtml !== undefined && Buffer.byteLength(fullHtml, "utf8") <= MAX_PAGE_BYTES / 2 ? fullHtml : undefined;
  const html = renderPage(profile, w, summary, earlier, analyses, analysisHtml !== undefined);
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
      files: [{ name: "index.html", contentBase64: Buffer.from(html, "utf8").toString("base64") }, ...(analysisHtml !== undefined ? [{ name: analysisFileName(w), contentBase64: Buffer.from(analysisHtml, "utf8").toString("base64") }] : [])],
      keep: profile.report.keep,
      ...(profile.report.pagesBaseUrl !== null ? { pagesBaseUrl: profile.report.pagesBaseUrl } : {}),
      idempotencyKey: analyses === undefined ? `ci-${w.name}` : `ci-${w.name}-analysis`,
    },
  };
}

export type PageStatus = { state: "none" } | { state: "published"; url: string | null } | { state: "failed"; attempts: number; reason: string };

/** What the evidence says of publishing this window's page: the newest publication that settled, or the failed attempts. */
export function pageStatus(evidence: readonly EvidenceRecord[], w: Window, stage: string = SUMMARIZE_STAGE): PageStatus {
  const attempted = new Set<string>();
  let attempts = 0;
  let reason = "";
  for (const e of evidence) {
    if (!isObject(e.payload)) continue;
    const producer = e.payload["producer"];
    if (!isObject(producer) || producer["executorId"] !== PUBLISH_REPORT.id || producer["stageId"] !== stage) continue;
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
