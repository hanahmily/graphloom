// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { randomBytes } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { CREATE_PULL_REVIEW, PUBLISH_REPORT } from "../src/kit/constants.js";
import { parseProfile } from "../src/kit/profile.js";
import { MAX_REPORT_INPUT_BYTES, planReport, reportLine, reportPath, reportStatus, stripAppendixLinks } from "../src/kit/reportpages.js";
import { REHEARSAL_HEAD } from "../src/rehearsal.js";
import { BANYANDB, simulate, type Simulation } from "./support.js";

const PAGES = { repo: "hanahmily/pr-reports", keep: 3 };
const withPages = (comments: Record<string, unknown> = {}) => ({ comments: { reportPages: PAGES, ...comments } });
const GRANTED = [{ id: CREATE_PULL_REVIEW.id, version: "1", effectGranted: true }, { id: PUBLISH_REPORT.id, version: "1", effectGranted: true }];
const end = (over: Parameters<typeof simulate>[0] = {}): Simulation => simulate({ scenarioName: "needs-author-purpose", maxSteps: 900, through: "end", ...over });
const stopOf = (s: Simulation) => (s.final.action.type === "stop" ? s.final.action.stop : undefined);
const PR = { owner: "apache", repo: "SkyWalking-BanyanDB", number: 7, head: "0123456789abcdef0123456789abcdef01234567" };

describe("comments.reportPages (design-pr-review-graph.md §6.11.1)", () => {
  it("is read by the intake review, checked and ignored by the PR review, and absent by default", () => {
    expect(parseProfile({ ...BANYANDB, comments: { reportPages: { repo: "a/b" } } }, "pr-intake-review").comments.reportPages).toEqual({ repo: "a/b" });
    expect(parseProfile({ ...BANYANDB, comments: { reportPages: { repo: "a/b", branch: "gh-pages", keep: 5, baseUrl: "https://reports.example.org/" } } }, "pr-intake-review").comments.reportPages).toEqual({ repo: "a/b", branch: "gh-pages", keep: 5, baseUrl: "https://reports.example.org" });
    expect(parseProfile({ ...BANYANDB }, "pr-intake-review").comments.reportPages).toBeUndefined();
    expect(parseProfile({ ...BANYANDB, comments: { reportPages: { repo: "a/b" } } }, "pr-review").comments.reportPages).toBeUndefined();
  });

  it.each([
    [{ repo: "not-a-repo" }, /owner\/name/],
    [{ repo: "a/b", keep: 0 }, /keep/],
    [{ repo: "a/b", keep: 11 }, /keep/],
    [{ repo: "a/b", baseUrl: "http://x.example" }, /https/],
    [{ repo: "a/b", extra: 1 }, /extra/],
    ["a/b", /object/],
  ])("refuses %j", (bad, message) => {
    expect(() => parseProfile({ ...BANYANDB, comments: { reportPages: bad } }, "pr-intake-review")).toThrow(message);
    expect(() => parseProfile({ ...BANYANDB, comments: { reportPages: bad } }, "pr-review")).toThrow(message);
  });
});

describe("what a publication carries", () => {
  it("the path is the repository, the pull request and the head, in characters a Pages path holds", () => {
    expect(reportPath(PR)).toBe("skywalking-banyandb/7/0123456789ab");
    expect(reportPath({ ...PR, repo: ".weird repo" })).toBe("weird-repo/7/0123456789ab");
  });

  it("the report and its appendix, as given, with the profile's keep and one key per head", () => {
    const plan = planReport({ repo: "hanahmily/pr-reports", keep: 3, branch: "pages" }, PR, "<html>a</html>", "<html>b</html>");
    expect(plan).toMatchObject({ state: "publish", files: ["review.html", "review-appendix.html"] });
    if (plan.state !== "publish") return;
    expect(plan.input).toEqual({
      owner: "hanahmily",
      repo: "pr-reports",
      branch: "pages",
      path: "skywalking-banyandb/7/0123456789ab",
      files: [{ name: "review.html", contentBase64: Buffer.from("<html>a</html>").toString("base64") }, { name: "review-appendix.html", contentBase64: Buffer.from("<html>b</html>").toString("base64") }],
      keep: 3,
      idempotencyKey: "report-0123456789ab",
    });
  });

  it("sends both gzipped, in one job, when the plain pair does not fit one input (a real report's appendix is far past it)", () => {
    const big = `<p>${"<a href=\"review-appendix.html#q-Q1\">Full answer</a> ".repeat(8000)}</p>`;
    const plan = planReport({ repo: "a/b" }, PR, "<html>a</html>", big);
    expect(plan).toMatchObject({ state: "publish", files: ["review.html", "review-appendix.html"] });
    expect(plan.state === "publish" && plan.note).toBeUndefined();
    const files = (plan as unknown as { input: { files: Array<{ name: string; encoding?: string; contentBase64: string }> } }).input.files;
    expect(files.map((f) => f.encoding)).toEqual(["gzip", "gzip"]);
    expect(gunzipSync(Buffer.from(files[1]!.contentBase64, "base64")).toString("utf8")).toBe(big);
  });

  it("leaves the appendix out, removes the links to it and says so, only when the pair does not fit even gzipped", () => {
    const noise = (n: number): string => randomBytes(n).toString("base64");
    const page = `<p>${noise(1000)}</p><a class="x" href="review-appendix.html#q-Q2">Full answer</a> and <a href="review-appendix.html">appendix</a>`;
    const plan = planReport({ repo: "a/b" }, PR, page, noise(400_000));
    expect(plan).toMatchObject({ state: "publish", files: ["review.html"], note: expect.stringContaining("links to it were removed") });
    const sent = Buffer.from((plan as unknown as { input: { files: Array<{ contentBase64: string }> } }).input.files[0]!.contentBase64, "base64").toString("utf8");
    expect(sent).toContain("Full answer and appendix");
    expect(sent).not.toContain("review-appendix.html");
  });

  it("removes only the links to the appendix", () => {
    expect(stripAppendixLinks('<a href="https://x/y">keep</a> <a href="review-appendix.html#q-Q1">gone</a>')).toBe('<a href="https://x/y">keep</a> gone');
  });

  it("publishes nothing past one input, and nothing that holds a credential", () => {
    expect(planReport({ repo: "a/b" }, PR, randomBytes(MAX_REPORT_INPUT_BYTES).toString("base64"))).toMatchObject({ state: "skip", reason: expect.stringContaining("more than one publication carries") });
    const token = `ghp_${"a".repeat(36)}`;
    expect(planReport({ repo: "a/b" }, PR, `<p>${token}</p>`)).toMatchObject({ state: "skip", reason: expect.stringContaining("credential") });
    expect(JSON.stringify(planReport({ repo: "a/b" }, PR, `<p>${token}</p>`))).not.toContain(token);
  });

  it("what the evidence says: nothing, the page, or a failure", () => {
    const rec = (github: Record<string, unknown>) => ({ ref: "e1", kind: "other" as const, candidateDigest: "d", payload: { producer: { operationId: "op1", stageId: "publish", attempt: 1, purpose: "diagnostic", readOnly: false, kind: "command", executorId: PUBLISH_REPORT.id }, github } });
    const key = "report-0123456789ab";
    expect(reportStatus([], PR.head)).toEqual({ state: "none" });
    expect(reportStatus([rec({ outcome: "published", idempotencyKey: key, urls: { "review.html": "https://o.github.io/r/p/review.html" } })], PR.head)).toEqual({ state: "published", url: "https://o.github.io/r/p/review.html" });
    expect(reportStatus([rec({ outcome: "refused", idempotencyKey: key, urls: {} })], PR.head)).toMatchObject({ state: "failed", attempts: 1 });
    // A page whose address is not https is never linked.
    expect(reportStatus([rec({ outcome: "published", idempotencyKey: key, urls: { "review.html": "javascript:alert(1)" } })], PR.head)).toMatchObject({ state: "failed" });
    expect(reportLine("https://o.github.io/r/p/review.html")).toBe("[Full report](https://o.github.io/r/p/review.html)");
  });
});

describe("a run that publishes the report", () => {
  it("publishes before it posts, and the review links the page right after its first lines", () => {
    const sim = end({ config: withPages(), executors: GRANTED });
    expect(sim.github.reports).toHaveLength(1);
    const report = sim.github.reports[0]!;
    expect(report).toMatchObject({ owner: "hanahmily", repo: "pr-reports", keep: 3, idempotencyKey: `report-${REHEARSAL_HEAD.slice(0, 12)}` });
    expect((report.files as Array<{ name: string }>).map((f) => f.name)).toEqual(["review.html", "review-appendix.html"]);
    const order = sim.jobs.map((j) => j.executor?.id).filter((id) => id === PUBLISH_REPORT.id || id === CREATE_PULL_REVIEW.id);
    expect(order).toEqual([PUBLISH_REPORT.id, CREATE_PULL_REVIEW.id]);
    const lines = String(sim.github.creates[0]!.body).split("\n");
    expect(lines[0]).toMatch(/^Changes requested: \d+ open$/);
    expect(lines[1]).toMatch(/^<!-- graphloom-intake-review: /);
    expect(lines.slice(2, 12).join("\n")).toContain(`[Full report](https://hanahmily.github.io/pr-reports/${String(report.path)}/review.html)`);
    expect(stopOf(sim)!.blocker).toContain(`; report https://hanahmily.github.io/pr-reports/${String(report.path)}/review.html`);
  });

  it("publishes exactly what the report holds: the page is the recorded review.html", () => {
    const sim = end({ config: withPages(), executors: GRANTED });
    const files = sim.github.reports[0]!.files as Array<{ name: string; contentBase64: string }>;
    const html = Buffer.from(files[0]!.contentBase64, "base64").toString("utf8");
    expect(html.startsWith("<!DOCTYPE html>") || html.startsWith("<!doctype html>")).toBe(true);
    // No script and no handler: the report is inert, and nothing is added to it here.
    expect(html).not.toMatch(/<script|\son[a-z]+\s*=/i);
  });

  it("posts the review unchanged, and says so, when the profile publishes nothing", () => {
    const sim = end({ executors: GRANTED });
    expect(sim.github.reports).toEqual([]);
    expect(String(sim.github.creates[0]!.body)).not.toContain("Full report");
    expect(stopOf(sim)!.blocker).not.toContain("report");
  });

  it("posts the review without the link, and says why, when the runner grants no report write", () => {
    const sim = end({ config: withPages(), executors: [{ id: CREATE_PULL_REVIEW.id, effectGranted: true }, { id: PUBLISH_REPORT.id, effectGranted: false }] });
    expect(sim.github.reports).toEqual([]);
    expect(sim.github.creates).toHaveLength(1);
    expect(String(sim.github.creates[0]!.body)).not.toContain("Full report");
    expect(stopOf(sim)!.blocker).toContain("the report was not published (the runner config grants no github.reportTokenEnv)");
  });

  it("tries again once, then posts the review without the link when the publication keeps failing", () => {
    const sim = end({ config: withPages(), executors: GRANTED, report: ["fail"] });
    expect(sim.github.reports).toHaveLength(2);
    expect(sim.github.creates).toHaveLength(1);
    expect(String(sim.github.creates[0]!.body)).not.toContain("Full report");
    expect(stopOf(sim)!.blocker).toContain("the report was not published (the publication ended refused)");
  });

  it("links the page of the second attempt when the first failed", () => {
    const sim = end({ config: withPages(), executors: GRANTED, report: ["fail", "publish"] });
    expect(sim.github.reports).toHaveLength(2);
    expect(String(sim.github.creates[0]!.body)).toContain("[Full report](https://hanahmily.github.io/pr-reports/");
  });

  it("a clean round 1 publishes the report and posts its review with the link", () => {
    const sim = simulate({ scenarioName: "design-clean", maxSteps: 900, through: "end", config: withPages(), executors: GRANTED });
    expect(sim.github.reports).toHaveLength(1);
    expect(stopOf(sim)!.reason).toBe("complete");
    const body = String(sim.github.creates[0]!.body);
    expect(body.split("\n")[0]).toBe("Intake review: no open items");
    expect(body).toContain("[Full report](https://hanahmily.github.io/pr-reports/");
    expect(stopOf(sim)!.blocker).toContain("; report https://hanahmily.github.io/pr-reports/");
  });
});
