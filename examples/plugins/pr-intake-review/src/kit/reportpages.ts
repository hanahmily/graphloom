// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Publishing a review's HTML report to a Pages repository (design-pr-review-graph.md §6.11.1), as the intake review's Publish
 * stage does it: what one `graphloom.github/publish-report` job carries, and what the evidence says of the attempts. Pure
 * functions; the job and the review that links the page are the graph's. The page is the report exactly as the plugin rendered
 * it (every value escaped when it was rendered), so nothing the pull request's author wrote is injected here.
 */
import { gzipSync } from "node:zlib";
import type { EvidenceRecord } from "@graphloom/sdk";
import { MAX_EXECUTOR_INPUT_BYTES } from "@graphloom/sdk";
import { PUBLISH_REPORT, PUBLISH_STAGE } from "./constants.js";
import { isObject, producer } from "./evidence.js";
import type { ReportPagesConfig } from "./profile.js";
import type { PullRequest } from "./request.js";
import { secretFindings } from "./secrets.js";

/** The bytes the executor input may carry, below the executor-input bound with room for the rest of the input. */
export const MAX_REPORT_INPUT_BYTES = MAX_EXECUTOR_INPUT_BYTES - 6_000;
/** Attempts at publishing one head before the review is posted without the link. */
export const MAX_PUBLISH_ATTEMPTS = 2;

export const REPORT_FILE = "review.html";
export const APPENDIX_FILE = "review-appendix.html";

/** The idempotency key of one head's publication. */
export const reportKey = (head: string): string => `report-${head.slice(0, 12)}`;

/** The directory a head's report goes in: `<repository>/<pull request>/<head>`, in the characters a Pages path may hold. */
export function reportPath(pr: Pick<PullRequest, "repo" | "number" | "head">): string {
  const project = pr.repo.toLowerCase().replace(/[^a-z0-9._-]/g, "-").replace(/^\.+/, "");
  return `${project === "" ? "repo" : project}/${pr.number}/${pr.head.slice(0, 12).toLowerCase()}`;
}

const b64 = (text: string): { contentBase64: string; bytes: number } => {
  const buf = Buffer.from(text, "utf8");
  return { contentBase64: buf.toString("base64"), bytes: buf.length };
};
/** The page gzipped (the executor unpacks it): an HTML report packs to a fraction of its size, so a page past one executor input is still sent whole. */
const gz = (text: string): { contentBase64: string; bytes: number; encoding: "gzip" } => {
  const raw = Buffer.from(text, "utf8");
  return { contentBase64: gzipSync(raw, { level: 9 }).toString("base64"), bytes: raw.length, encoding: "gzip" };
};

/**
 * The report's links to the appendix, removed: `<a href="review-appendix.html#q-Q2">Full answer</a>` becomes `Full answer`. A page
 * published without its appendix carries no link that would not resolve.
 */
export function stripAppendixLinks(html: string): string {
  return html.replace(new RegExp(`<a\\b[^>]*\\bhref="${APPENDIX_FILE.replace(".", "\\.")}[^"]*"[^>]*>([\\s\\S]*?)</a>`, "g"), "$1");
}

export type ReportPlan =
  | { state: "publish"; input: Record<string, unknown>; files: string[]; note?: string }
  | { state: "skip"; reason: string };

/**
 * What to publish for `pr`: `review.html` and `review-appendix.html` in one job, each gzipped when the plain text would not fit one
 * executor input. Only when the pair does not fit even gzipped is the appendix left out: then the page goes alone with its
 * links to the appendix removed, and the plan's note says so. A report that holds what looks like a credential, or is too large to
 * send, is not published (the review is posted without the link).
 */
export function planReport(config: ReportPagesConfig, pr: Pick<PullRequest, "owner" | "repo" | "number" | "head">, html: string, appendix?: string): ReportPlan {
  const [owner, repo] = config.repo.split("/") as [string, string];
  const secrets = secretFindings(html + (appendix !== undefined ? `\n${appendix}` : ""));
  if (secrets.length > 0) return { state: "skip", reason: `the report holds what looks like a credential (${[...new Set(secrets)].slice(0, 3).join("; ")}); it was not published` };
  type F = { name: string; contentBase64: string; encoding?: "gzip" };
  const base = (files: F[]): Record<string, unknown> => ({
    owner,
    repo,
    ...(config.branch !== undefined ? { branch: config.branch } : {}),
    path: reportPath(pr),
    files,
    ...(config.keep !== undefined ? { keep: config.keep } : {}),
    ...(config.baseUrl !== undefined ? { pagesBaseUrl: config.baseUrl } : {}),
    idempotencyKey: reportKey(pr.head),
  });
  const fits = (input: Record<string, unknown>): boolean => Buffer.byteLength(JSON.stringify(input), "utf8") <= MAX_REPORT_INPUT_BYTES;
  const file = (name: string, text: string, packed: boolean): F => {
    if (!packed) return { name, contentBase64: b64(text).contentBase64 };
    return { name, contentBase64: gz(text).contentBase64, encoding: "gzip" };
  };
  const attempts: Array<{ pages: Array<[string, string]>; note?: string }> = [
    ...(appendix !== undefined ? [{ pages: [[REPORT_FILE, html], [APPENDIX_FILE, appendix]] as Array<[string, string]> }] : []),
    { pages: [[REPORT_FILE, appendix !== undefined ? stripAppendixLinks(html) : html]], ...(appendix !== undefined ? { note: "the appendix was left out: it does not fit with the report even packed, and the report's links to it were removed" } : {}) },
  ];
  for (const a of attempts) for (const packed of [false, true]) {
    const input = base(a.pages.map(([name, text]) => file(name, text, packed)));
    if (fits(input)) return { state: "publish", input, files: a.pages.map(([name]) => name), ...(a.note !== undefined ? { note: a.note } : {}) };
  }
  return { state: "skip", reason: `the report is ${b64(html).bytes} bytes, more than one publication carries (${MAX_REPORT_INPUT_BYTES} bytes of input, packed too)` };
}

/** What the evidence says of publishing this head's report. */
export type ReportStatus =
  | { state: "none" }
  | { state: "published"; url: string; appendixUrl?: string }
  | { state: "failed"; attempts: number; reason: string };

/** The publish attempts of the Publish stage for `head`, and the outcome of the last: the page's address when it is on the site. */
export function reportStatus(evidence: readonly EvidenceRecord[], head: string): ReportStatus {
  const key = reportKey(head);
  const attempts = evidence.filter((e) => producer(e)?.stageId === PUBLISH_STAGE && producer(e)?.executorId === PUBLISH_REPORT.id);
  const last = attempts.at(-1);
  if (last === undefined) return { state: "none" };
  const g = isObject(last.payload) && isObject(last.payload.github) ? last.payload.github : {};
  const urls = isObject(g.urls) ? g.urls : {};
  const url = urls[REPORT_FILE];
  if ((g.outcome === "published" || g.outcome === "unchanged") && g.idempotencyKey === key && typeof url === "string" && /^https:\/\/[^\s<>"')]+$/.test(url)) {
    const appendixUrl = urls[APPENDIX_FILE];
    return { state: "published", url, ...(typeof appendixUrl === "string" && /^https:\/\/[^\s<>"')]+$/.test(appendixUrl) ? { appendixUrl } : {}) };
  }
  return { state: "failed", attempts: attempts.length, reason: typeof g.outcome === "string" ? `the publication ended ${g.outcome}` : "the publication did not complete" };
}

/** The line a review carries for its published report: a link, and nothing from the pull request. */
export const reportLine = (url: string): string => `[Full report](${url})`;
