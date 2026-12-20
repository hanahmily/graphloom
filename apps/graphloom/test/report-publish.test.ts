// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

// The report executor through the CLI runner, as the review graphs' Publish stage uses it (docs/design-pr-review-graph.md §6.11.1):
// served on github.reportTokenEnv's token alone, against the fake GitHub's Git Data API.
import { afterEach, describe, expect, it } from "vitest";
import { startFakeGitHub, type FakeGitHub } from "@graphloom/executor-github/testing";
import type { JobSpec } from "@graphloom/sdk";
import { createCliRunner } from "../dist/cli-runner.js";
import { parseRunnerConfig } from "../src/runner-config.js";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
});

const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");
const job = (extra: Record<string, unknown> = {}): JobSpec => ({
  stageId: "publish",
  kind: "command",
  purpose: "diagnostic",
  effect: "write",
  instruction: "Publish the report",
  executor: { id: "graphloom.github/publish-report", version: "1" },
  input: {
    owner: "acme",
    repo: "pr-reports",
    path: "widget/7/0123456789ab",
    files: [{ name: "review.html", contentBase64: b64("<!doctype html><p>report</p>") }, { name: "review-appendix.html", contentBase64: b64("<p>more</p>") }],
    keep: 2,
    idempotencyKey: "report-0123456789ab",
    ...extra,
  },
});

async function setup(github: { tokenEnv?: string; writeTokenEnv?: string; reportTokenEnv?: string }, env: Record<string, string>) {
  const fake: FakeGitHub = await startFakeGitHub({ issues: [], pulls: [] });
  closers.push(() => fake.close());
  const repo = fake.reportRepo("acme/pr-reports", { ".nojekyll": "" });
  const dir = await mkdtemp(path.join(os.tmpdir(), "gl-report-publish-"));
  closers.push(() => rm(dir, { recursive: true, force: true }));
  const runner = createCliRunner(parseRunnerConfig({ harness: "claude-code", allowUnrestricted: true, github: { ...github, baseUrl: fake.baseUrl } }), env);
  const ctx = { runId: "direct", operationId: "op-report", generation: 1, worktreePath: dir, artifactDir: dir };
  return { fake, repo, runner, ctx };
}

describe("publishing a report through the CLI runner", () => {
  it("commits the pages on the report token's grant, and no other token is used for it", async () => {
    const { fake, repo, runner, ctx } = await setup({ tokenEnv: "GL_R_READ", writeTokenEnv: "GL_R_WRITE", reportTokenEnv: "GL_R_REPORT" }, { GL_R_READ: "read-tok", GL_R_WRITE: "write-tok", GL_R_REPORT: "report-tok" });
    const result = await runner.runJob(job(), ctx);
    expect(result.status, result.summary).toBe("ok");
    expect(repo.files()).toMatchObject({ "widget/7/0123456789ab/review.html": "<!doctype html><p>report</p>", "widget/7/0123456789ab/review-appendix.html": "<p>more</p>" });
    expect(JSON.stringify(result.evidence)).toContain("https://acme.github.io/pr-reports/widget/7/0123456789ab/review.html");
    const writes = fake.requests.filter((r) => r.method !== "GET");
    expect(writes.length).toBeGreaterThan(0);
    expect(new Set(fake.requests.map((r) => r.authorization))).toEqual(new Set(["Bearer report-tok"]));
    // Again: the same bytes are `unchanged`, with no write.
    const before = writes.length;
    const again = await runner.runJob(job(), { ...ctx, operationId: "op-report-2" });
    expect(JSON.stringify(again.evidence)).toContain("unchanged");
    expect(fake.requests.filter((r) => r.method !== "GET")).toHaveLength(before);
  }, 60_000);

  it("is served with its write withheld without the report token, whatever other tokens are set", async () => {
    const { fake, repo, runner, ctx } = await setup({ tokenEnv: "GL_R_READ", writeTokenEnv: "GL_R_WRITE", reportTokenEnv: "GL_R_REPORT" }, { GL_R_READ: "read-tok", GL_R_WRITE: "write-tok" });
    const published = (await runner.describeExecutors!()).find((e) => e.id === "graphloom.github/publish-report");
    expect(published).toMatchObject({ effect: "write", effectGranted: false });
    const result = await runner.runJob(job(), ctx);
    expect(result.status).toBe("failed");
    expect(fake.requests.filter((r) => r.method !== "GET")).toEqual([]);
    expect(Object.keys(repo.files())).toEqual([".nojekyll"]);
  }, 60_000);

  it("refuses a path outside the reports tree and a file type that could run, writing nothing", async () => {
    const { fake, repo, runner, ctx } = await setup({ tokenEnv: "GL_R_READ", reportTokenEnv: "GL_R_REPORT" }, { GL_R_READ: "read-tok", GL_R_REPORT: "report-tok" });
    const traversal = await runner.runJob(job({ path: "widget/../../.github/workflows" }), ctx);
    expect(traversal.status).toBe("failed");
    const script = await runner.runJob(job({ files: [{ name: "evil.js", contentBase64: b64("alert(1)") }] }), { ...ctx, operationId: "op-js" });
    expect(script.status).toBe("failed");
    expect(fake.requests.filter((r) => r.method !== "GET")).toEqual([]);
    expect(Object.keys(repo.files())).toEqual([".nojekyll"]);
  }, 60_000);
});
