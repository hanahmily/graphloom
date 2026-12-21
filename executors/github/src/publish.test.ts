// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import os from "node:os";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import type { ExecutorDefinition } from "@graphloom/sdk";
import { GITHUB_API_URL_ENV } from "./client.js";
import { GITHUB_REPORT_CREDENTIAL, GITHUB_REPORT_EXECUTOR_IDS, githubReportBinding, githubReportExecutorPackage } from "./package.js";
import { blobSha, executors, MAX_REPORT_FILE_BYTES, publishProblem } from "./publish.js";
import { startFakeGitHub, type FakeGitHub } from "./testing/fake-github.js";

const TOKEN = "ghp_report_secret_token_value";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!().catch(() => undefined);
});

interface Output {
  status: "ok" | "failed";
  summary: string;
  evidence?: { kind: string; payload: { github: Record<string, unknown> } }[];
}

async function fake(files: Record<string, string> = { "README.md": "reports\n" }): Promise<FakeGitHub> {
  const server = await startFakeGitHub({});
  server.reportRepo("acme/pr-reports", files);
  cleanups.push(() => server.close());
  return server;
}

const publish = executors.find((e) => e.id === "graphloom.github/publish-report") as ExecutorDefinition;
const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");

async function run(server: FakeGitHub, input: Record<string, unknown> = {}, token: string | null = TOKEN): Promise<Output> {
  const full = { owner: "acme", repo: "pr-reports", path: "banyandb/7/aaaaaaaaaaaa", files: [{ name: "review.html", contentBase64: b64("<h1>one</h1>") }], idempotencyKey: "report-7-a", ...input };
  if (publish.inputSchema && !publish.inputSchema(full)) return { status: "failed", summary: `input failed validation: ${publish.inputProblem?.(full)}` };
  process.env[GITHUB_API_URL_ENV] = server.baseUrl;
  return (await publish.execute(full, {
    runId: "run-1",
    operationId: "op-1",
    generation: 1,
    worktreePath: os.tmpdir(),
    artifactDir: os.tmpdir(),
    credentials: { get: async (name) => (name === GITHUB_REPORT_CREDENTIAL && token !== null ? token : undefined) },
  })) as Output;
}

const github = (o: Output): Record<string, unknown> => o.evidence?.[0]?.payload.github ?? {};
const repoOf = (server: FakeGitHub) => server.gitRepos.get("acme/pr-reports")!;
const heads = (server: FakeGitHub, parent: string): string[] => (JSON.parse(repoOf(server).files()[`${parent}/index.json`] ?? '{"heads":[]}') as { heads: { name: string }[] }).heads.map((h) => h.name);

describe("publish-report", () => {
  it("is the report package's alone, on its own credential, and a write", () => {
    expect(GITHUB_REPORT_EXECUTOR_IDS).toEqual(["graphloom.github/publish-report"]);
    expect(githubReportExecutorPackage.credentials).toEqual([GITHUB_REPORT_CREDENTIAL]);
    expect(publish.effect).toBe("write");
    expect(githubReportBinding({}).allowedEffects).toEqual(["read"]);
    expect(githubReportBinding({ token: "t" }).allowedEffects).toEqual(["read", "write"]);
  });

  it("publishes the files and the heads index in one commit, and answers the Pages URLs", async () => {
    const server = await fake();
    const before = repoOf(server).branches.get("main");
    const r = await run(server, { files: [{ name: "review.html", contentBase64: b64("<h1>one</h1>") }, { name: "review-appendix.html", contentBase64: b64("<h1>two</h1>") }] });
    expect(r.status).toBe("ok");
    expect(github(r)).toMatchObject({ outcome: "published", urls: { "review.html": "https://acme.github.io/pr-reports/banyandb/7/aaaaaaaaaaaa/review.html", "review-appendix.html": "https://acme.github.io/pr-reports/banyandb/7/aaaaaaaaaaaa/review-appendix.html" }, pruned: [] });
    const files = repoOf(server).files();
    expect(files["banyandb/7/aaaaaaaaaaaa/review.html"]).toBe("<h1>one</h1>");
    expect(files["banyandb/7/aaaaaaaaaaaa/review-appendix.html"]).toBe("<h1>two</h1>");
    expect(files["README.md"]).toBe("reports\n");
    expect(heads(server, "banyandb/7")).toEqual(["aaaaaaaaaaaa"]);
    const head = repoOf(server).branches.get("main")!;
    expect(repoOf(server).commits.get(head)!.parents).toEqual([before]);
  });

  it("a gzipped file is unpacked before it is written, so a page past one input is sent whole", async () => {
    const server = await fake();
    const page = `<h1>${"report ".repeat(60_000)}</h1>`;
    const r = await run(server, { files: [{ name: "review.html", contentBase64: gzipSync(Buffer.from(page)).toString("base64"), encoding: "gzip" }] });
    expect(github(r)).toMatchObject({ outcome: "published" });
    expect(repoOf(server).files()["banyandb/7/aaaaaaaaaaaa/review.html"]).toBe(page);
  });

  it("refuses data that is not gzip, or that unpacks past the file bound: nothing is written", async () => {
    const server = await fake();
    const before = repoOf(server).branches.get("main");
    const notGzip = await run(server, { files: [{ name: "review.html", contentBase64: b64("<h1>plain</h1>"), encoding: "gzip" }] });
    expect(notGzip.summary).toContain("not gzip data");
    const bomb = gzipSync(Buffer.alloc(MAX_REPORT_FILE_BYTES + 1, 97)).toString("base64");
    const big = await run(server, { files: [{ name: "review.html", contentBase64: bomb, encoding: "gzip" }] });
    expect(big.summary).toContain("unpacks to more than");
    expect(repoOf(server).branches.get("main")).toBe(before);
  });

  it("the same call again writes nothing: unchanged (this also settles an ambiguous earlier attempt)", async () => {
    const server = await fake();
    await run(server);
    const head = repoOf(server).branches.get("main");
    const r = await run(server);
    expect(github(r)).toMatchObject({ outcome: "unchanged" });
    expect(repoOf(server).branches.get("main")).toBe(head);
  });

  it("a changed file of the same head is updated; a new head is added and the superseded ones beyond `keep` are deleted in the same commit", async () => {
    const server = await fake();
    await run(server, { keep: 2 });
    await run(server, { keep: 2, files: [{ name: "review.html", contentBase64: b64("<h1>one v2</h1>") }] });
    expect(repoOf(server).files()["banyandb/7/aaaaaaaaaaaa/review.html"]).toBe("<h1>one v2</h1>");
    await run(server, { keep: 2, path: "banyandb/7/bbbbbbbbbbbb", idempotencyKey: "report-7-b" });
    expect(heads(server, "banyandb/7")).toEqual(["aaaaaaaaaaaa", "bbbbbbbbbbbb"]);
    const r = await run(server, { keep: 2, path: "banyandb/7/cccccccccccc", idempotencyKey: "report-7-c" });
    expect(github(r)).toMatchObject({ outcome: "published", pruned: ["aaaaaaaaaaaa"] });
    const files = Object.keys(repoOf(server).files()).sort();
    expect(files).toEqual(["README.md", "banyandb/7/bbbbbbbbbbbb/review.html", "banyandb/7/cccccccccccc/review.html", "banyandb/7/index.json"]);
    expect(heads(server, "banyandb/7")).toEqual(["bbbbbbbbbbbb", "cccccccccccc"]);
  });

  it("another pull request's reports are never touched by a prune", async () => {
    const server = await fake();
    await run(server, { path: "banyandb/8/dddddddddddd", idempotencyKey: "k8" });
    for (const h of ["a", "b", "c"]) await run(server, { keep: 1, path: `banyandb/7/${h.repeat(12)}`, idempotencyKey: `k7${h}` });
    expect(heads(server, "banyandb/7")).toEqual(["cccccccccccc"]);
    expect(Object.keys(repoOf(server).files())).toContain("banyandb/8/dddddddddddd/review.html");
  });

  it("refuses a path outside the report directories and files that are not report files: nothing is written", async () => {
    const server = await fake();
    const head = repoOf(server).branches.get("main");
    for (const path of ["../etc/x", "banyandb/../x", ".github/workflows", "Banyandb/7", "a/b/c/d/e", "banyandb//7", "/abs"]) {
      expect((await run(server, { path })).summary, path).toContain("failed validation");
    }
    for (const files of [[{ name: "run.js", contentBase64: b64("x") }], [{ name: "index.json", contentBase64: b64("{}") }], [{ name: "review.html", contentBase64: "not base64!" }], [{ name: "a.html", contentBase64: b64("x") }, { name: "a.html", contentBase64: b64("y") }], [{ name: "../x.html", contentBase64: b64("x") }]]) {
      expect((await run(server, { files })).status).toBe("failed");
    }
    expect(publishProblem({ path: "banyandb/7/a", files: [{ name: "big.html", contentBase64: Buffer.alloc(1_048_577).toString("base64") }] })).toContain("bytes");
    expect(repoOf(server).branches.get("main")).toBe(head);
  });

  it("GitHub's refusals are settled outcomes: 403 (no permission), 404 (no such repository), 422", async () => {
    const forbidden = await fake();
    forbidden.refuseNext("GET", "/repos/acme/pr-reports/git/ref/heads/main", 403, "Resource not accessible by personal access token");
    expect(github(await run(forbidden))).toMatchObject({ outcome: "refused", status: 403 });
    const missing = await startFakeGitHub({});
    cleanups.push(() => missing.close());
    expect(github(await run(missing))).toMatchObject({ outcome: "refused", status: 404 });
    const invalid = await fake();
    invalid.refuseNext("POST", "/repos/acme/pr-reports/git/trees", 422, "Validation Failed");
    expect(github(await run(invalid))).toMatchObject({ outcome: "refused", status: 422 });
    expect(Object.keys(repoOf(invalid).files())).toEqual(["README.md"]);
  });

  it("a branch that moved under it (the ref update is not a fast-forward) is read again and the commit rebuilt", async () => {
    const server = await fake();
    server.refuseNext("PATCH", "/repos/acme/pr-reports/git/refs/heads/main", 422, "Update is not a fast forward");
    const r = await run(server);
    expect(github(r)).toMatchObject({ outcome: "published" });
    expect(repoOf(server).files()["banyandb/7/aaaaaaaaaaaa/review.html"]).toBe("<h1>one</h1>");
  });

  it("an interrupted write (the connection drops after GitHub applied it) is settled by reading back, never duplicated", async () => {
    const server = await fake();
    server.dropAfterNextWrite();
    const r = await run(server);
    expect(r.status).toBe("ok");
    expect(github(r).outcome).toMatch(/^(published|unchanged)$/);
    expect(repoOf(server).files()["banyandb/7/aaaaaaaaaaaa/review.html"]).toBe("<h1>one</h1>");
    expect(heads(server, "banyandb/7")).toEqual(["aaaaaaaaaaaa"]);
  });

  it("without the report credential it fails before reading anything", async () => {
    const server = await fake();
    const r = await run(server, {}, null);
    expect(r.status).toBe("failed");
    expect(r.summary).toContain("github.reportTokenEnv");
    expect(server.requests).toEqual([]);
  });

  it("refuses input with a field it does not know", async () => {
    const server = await fake();
    expect((await run(server, { overwrite: true })).summary).toContain("overwrite is not an input");
  });

  it("knows a file by its git blob id", () => {
    expect(blobSha(Buffer.from("hello\n"))).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
  });
});
