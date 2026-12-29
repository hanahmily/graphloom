// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { buildExcerpt, classify, fingerprintOf, logViewOf, normalizeSignature, scrubText } from "../src/index.js";
import type { ScanFailure } from "../src/model.js";
import { LOGS, answer, type World } from "../src/samples.js";

const viewOf = (text: string) => {
  const world: World = { runs: [], jobs: [], logs: { 1: text } };
  return logViewOf(answer(world, "graphloom.github/get-job-log", { owner: "o", repo: "r", jobId: 1 }))!;
};
const failure = (over: Partial<ScanFailure> = {}): ScanFailure => ({ runId: 1, attempt: 1, jobId: 1, jobName: "unit (ubuntu-latest)", conclusion: "failure", failedStep: "Run tests", kind: "base", completedAt: "2026-12-28T14:20:00Z", latestAttempt: 1, laterPassed: false, repeated: false, pullNumbers: [], actor: null, event: null, headSha: null, headBranch: null, headRepository: null, runUrl: null, jobUrl: null, startedAt: null, workflowPath: "w.yml", ...over }) as ScanFailure;
const fp = (text: string, over: Partial<ScanFailure> = {}): string => fingerprintOf(classify(failure(over), buildExcerpt(1, viewOf(text), 6000)));

describe("fingerprints", () => {
  it("are 12 hex characters and stable across timestamps, line numbers, durations and temp paths", () => {
    const a = fp(LOGS.goTest("TestMergeSeries", "4", "series_test.go:142"));
    const b = fp(LOGS.goTest("TestMergeSeries", "4", "series_test.go:187").replaceAll("2026-12-28T14", "2027-01-02T03").replaceAll("0.31s", "9.87s"));
    expect(a).toMatch(/^[0-9a-f]{12}$/);
    expect(b).toBe(a);
  });

  it("do not depend on the matrix cell, and differ for another test or another message", () => {
    const a = fp(LOGS.goTest(), { jobName: "unit (ubuntu-latest)" });
    expect(fp(LOGS.goTest(), { jobName: "unit (macos-14, 1.23)" })).toBe(a);
    expect(fp(LOGS.goTest("TestOther"))).not.toBe(a);
    expect(fp(LOGS.goTest("TestMergeSeries", "9"))).not.toBe(a);
  });

  it("name a lint or build failure by its tool diagnostic, not by the exit code", () => {
    const lint = classify(failure({ failedStep: "Run lint" }), buildExcerpt(1, viewOf(LOGS.lint()), 6000));
    expect(lint.kind).toBe("lint");
    expect(lint.signature).toContain("ineffectual assignment to err");
    const build = classify(failure({ failedStep: "Run build" }), buildExcerpt(1, viewOf(LOGS.build()), 6000));
    expect(build.kind).toBe("build");
    expect(build.signature).toContain("undefined: tsdb.NewSegment");
    expect(fp(LOGS.lint(), { failedStep: "Run lint" })).not.toBe(fp(LOGS.build(), { failedStep: "Run build" }));
  });

  it("tell two failures of one test apart by their diagnostics, in `go test -v` order as well as the plain one", () => {
    const a = fp(LOGS.goTestVerbose("TestMergeSeries", "expected 3 series, got 4"));
    const b = fp(LOGS.goTestVerbose("TestMergeSeries", "context deadline exceeded while flushing"));
    expect(a).not.toBe(b);
    expect(classify(failure(), buildExcerpt(1, viewOf(LOGS.goTestVerbose()), 6000)).signature).toBe("series_test.go:<n>: expected 3 series, got 4");
    // The same failure in either order is the same cluster only when its diagnostic is the same.
    expect(fp(LOGS.goTestVerbose("TestMergeSeries", "expected 3 series, got 4"))).toBe(a);
  });

  it("takes the message of a testify assertion, not its location line, and the expected and actual values of a comparison", () => {
    const testify = (expected: string, actual: string): string =>
      ["=== RUN   TestStore", "    store_test.go:123: ", "        \tError Trace:\tstore_test.go:123", "        \tError:      \tNot equal: ", `        \t            \texpected: ${expected}`, `        \t            \tactual  : ${actual}`, "        \tTest:       \tTestStore", "--- FAIL: TestStore (0.00s)", "FAIL", "##[error]Process completed with exit code 1."].join("\n");
    const a = fp(testify("3", "4"));
    expect(a).not.toBe(fp(testify("3", "5")));
    expect(classify(failure(), buildExcerpt(1, viewOf(testify("3", "4")), 6000)).signature).toContain("Not equal:");
    expect(fp(testify("3", "4"))).toBe(a);
  });

  it("fingerprints a panic by its message, not by the stack that follows it", () => {
    const panic = (message: string, frame: string): string => ["##[group]Run make test", "panic: " + message, "", "goroutine 51 [running]:", `${frame}(0xc000123456)`, "\t/home/runner/work/app/app/banyand/x.go:88 +0x1f", "##[error]Process completed with exit code 2."].join("\n");
    const a = fp(panic("bad configuration", "github.com/acme/app/banyand.Start"));
    expect(fp(panic("bad configuration", "github.com/acme/app/banyand.Other"))).toBe(a);
    expect(fp(panic("nil pointer dereference", "github.com/acme/app/banyand.Start"))).not.toBe(a);
  });

  it("classify a Ginkgo spec, a timeout and the platform's own failures", () => {
    expect(classify(failure(), buildExcerpt(1, viewOf(LOGS.ginkgo()), 6000)).kind).toBe("test");
    expect(classify(failure({ conclusion: "timed_out" }), buildExcerpt(1, viewOf(LOGS.timeout()), 6000)).kind).toBe("timeout");
    expect(classify(failure(), buildExcerpt(1, viewOf(LOGS.lostRunner()), 6000)).kind).toBe("infra");
    expect(classify(failure(), buildExcerpt(1, viewOf(LOGS.rateLimit()), 6000)).kind).toBe("infra");
    expect(classify(failure({ conclusion: "startup_failure", failedStep: null }), buildExcerpt(1, viewOf(""), 6000)).kind).toBe("infra");
  });

  it("normalize what varies and keep what is the message", () => {
    expect(normalizeSignature("2026-12-28T14:00:00.123Z foo_test.go:142: expected 3, got 4 after 1.5s")).toBe("foo_test.go:<n>: expected 3, got 4 after <dur>");
    expect(normalizeSignature("dial tcp 10.0.0.12:8080: connect: refused")).toBe("dial tcp <addr>: connect: refused");
    expect(normalizeSignature("open /tmp/go-build123/x: no such file")).toBe("open <tmp>: no such file");
    expect(normalizeSignature("x".repeat(500))).toHaveLength(200);
    // A source line number of four or five digits is a line, not a port: the same diagnostic at line 999 and at line 12000 is one failure.
    expect(normalizeSignature("banyand/thing.go:999:2: undefined: X")).toBe("banyand/thing.go:<n>: undefined: X");
    expect(normalizeSignature("banyand/thing.go:12000:2: undefined: X")).toBe("banyand/thing.go:<n>: undefined: X");
    expect(normalizeSignature("dial tcp localhost:12345: refused")).toBe("dial tcp localhost:<port>: refused");
  });
});

describe("excerpts", () => {
  it("are bounded by the profile's bytes however long the log is", () => {
    const long = Array.from({ length: 4000 }, (_, i) => `2026-12-28T14:00:00.000Z line ${i} ${"y".repeat(60)}`).join("\n");
    const text = `${long}\n2026-12-28T14:01:00.000Z ##[error]Process completed with exit code 1.`;
    for (const max of [1000, 2500, 6000]) {
      const e = buildExcerpt(1, viewOf(text), max);
      expect(Buffer.byteLength(e.text)).toBeLessThanOrEqual(max);
      expect(e.bytes).toBe(Buffer.byteLength(e.text));
      expect(e.text).toContain("exit code 1");
    }
  });

  it("keep the failing piece and strip the timestamps", () => {
    const e = buildExcerpt(1, viewOf(LOGS.goTest()), 6000);
    expect(e.text).toContain("--- FAIL: TestMergeSeries");
    expect(e.text).toContain("expected 3 series, got 4");
    expect(e.text).not.toMatch(/2026-12-28T/);
    expect(e.signals.goTest).toBe("TestMergeSeries");
  });

  it("record an expired log as a result", () => {
    const view = logViewOf(answer({ runs: [], jobs: [], logs: { 1: "expired" } }, "graphloom.github/get-job-log", { jobId: 1 }))!;
    const e = buildExcerpt(1, view, 6000);
    expect(e.expired).toBe(true);
    expect(e.text).toBe("");
  });
});

describe("the scrubber", () => {
  // Credential shapes are assembled here so no literal in the source looks like one.
  const ghp = "gh" + "p_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
  const aws = "AK" + "IA" + "ABCDEFGHIJKLMNOP";
  const bearer = "Bearer " + "abcdefghijklmnop.qrstuv";
  const pem = ["-----BEGIN RSA PRIV" + "ATE KEY-----", "MIIEpAIBAAKCAQEAxyz", "-----END RSA PRIV" + "ATE KEY-----"];

  it("removes tokens, bearer headers, URL credentials, secret assignments, env dumps and key blocks", () => {
    const text = [`token ${ghp}`, `key ${aws}`, `Authorization: ${bearer}`, "curl https://user:hunter2@example.com/x", "DB_PASSWORD=hunter2", "export MY_VAR=abc123", "api_key: abcdef", ...pem, "after the key"].join("\n");
    const out = scrubText(text);
    for (const leaked of [ghp, aws, "abcdefghijklmnop", "hunter2", "abc123", "abcdef", "MIIEpAIBAAKCAQEAxyz"]) expect(out).not.toContain(leaked);
    expect(out).toContain("after the key");
    expect(out).toContain("[scrubbed]");
  });

  it("keeps ordinary lines and the timestamp of a scrubbed line", () => {
    expect(scrubText("--- FAIL: TestX (0.31s)")).toBe("--- FAIL: TestX (0.31s)");
    expect(scrubText("2026-12-28T14:00:00.000Z SECRET_TOKEN=abc")).toBe("2026-12-28T14:00:00.000Z [scrubbed]");
  });

  it("also covers the signals a cluster signature is taken from, not only the excerpt text", () => {
    // An escape sequence inside a token defeats the executor's token pattern; stripping it for the signal must not rebuild a token.
    const split = "gh" + "p_" + "A1b2C3d4E5f6\u001b[0m" + "G7h8I9j0K1l2M3n4O5p6Q7r8";
    const text = `2026-12-28T14:00:00.000Z ##[error]cannot log in with ${split}\n`;
    const c = classify(failure({ failedStep: "Run lint" }), buildExcerpt(1, viewOf(text), 6000));
    expect(c.signature).not.toContain("A1b2C3d4E5f6G7h8");
    expect(c.signature).toContain("[scrubbed]");
  });

  it("is applied to an excerpt even if the executor's own scrub missed a line", () => {
    const e = buildExcerpt(1, viewOf(`${LOGS.goTest()}\n2026-12-28T14:05:00.000Z leaked ${ghp}`), 6000);
    expect(e.text).not.toContain(ghp);
  });
});
