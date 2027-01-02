// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { classify, classifyJob, SIGNATURES, type ChangedFile, type FailedJob, type PullFiles } from "../src/triage-classify.js";

/**
 * One fixture per row of the classifier's signature table (docs/design-pr-maintain.md §18.1): a scrubbed tail of a real log
 * (runner timestamps kept, tokens, runner paths and addresses removed), the failed job's steps, and the pull request's files.
 */

const TS = "2026-12-29T01:02:03.1234567Z";
const tail = (...lines: string[]): string => lines.map((l) => `${TS} ${l}`).join("\n");
const steps = (failed: string, ...before: string[]) => [...before.map((name) => ({ name, conclusion: "success" })), { name: failed, conclusion: "failure" }, { name: "Post job cleanup", conclusion: "success" }];
const job = (fields: Partial<FailedJob> & { log: string | undefined }): FailedJob => ({ workflow: "CI", workflowPath: ".github/workflows/ci.yml", job: "test", conclusion: "failure", steps: steps("Run tests", "Set up job", "Checkout"), ...fields });
const file = (path: string, added: string[] = [], extra: Partial<ChangedFile> = {}): ChangedFile => ({
  path,
  status: "modified",
  patch: `@@ -1,1 +1,${1 + added.length} @@\n context\n${added.map((l) => `+${l}`).join("\n")}`,
  patchOmitted: false,
  ...extra,
});
const files = (...f: ChangedFile[]): PullFiles => ({ files: f, complete: true });

// ---------------------------------------------------------------------------
// The fixtures

const NPM_GET_URI = tail(
  "##[group]Run npm install -g markdown-link-check@3.12.2",
  "npm install -g markdown-link-check@3.12.2",
  "shell: /usr/bin/bash -e {0}",
  "##[endgroup]",
  "npm ERR! code ETIMEDOUT",
  "npm ERR! syscall connect",
  "npm ERR! errno ETIMEDOUT",
  "npm ERR! network request to https://registry.npmjs.org/get-uri/-/get-uri-8.0.4.tgz failed, reason: connect ETIMEDOUT 104.16.0.1:443",
  "npm ERR! network This is a problem related to network connectivity.",
  "npm ERR! network In most cases you are behind a proxy or have bad network settings.",
  "npm ERR! A complete log of this run can be found in: /home/runner/.npm/_logs/2026-12-29T01_02_00_000Z-debug-0.log",
  "##[error]Process completed with exit code 1.",
);
const CHECK_DEAD_LINKS = { workflow: "CheckDeadLinks", workflowPath: ".github/workflows/dead-links.yml", job: "check-links", steps: steps("Install link checker", "Set up job", "Checkout") };

const DOCKER_RATE_LIMIT = tail(
  "##[group]Run docker pull postgres:16",
  "docker pull postgres:16",
  "##[endgroup]",
  "Error response from daemon: toomanyrequests: You have reached your pull rate limit. You may increase the limit by authenticating and upgrading: https://www.docker.com/increase-rate-limit",
  "##[error]Process completed with exit code 1.",
);
const DOCKER_TLS = tail(
  "##[group]Run docker compose pull",
  "Pulling db ... ",
  "Error response from daemon: Get \"https://registry-1.docker.io/v2/\": net/http: TLS handshake timeout",
  "##[error]Process completed with exit code 18.",
);

const LYCHEE_TRANSIENT = tail(
  "##[group]Run lycheeverse/lychee-action@v2",
  "[TIMEOUT] https://slow.example.org/docs/guide | Timeout",
  "[503] https://status.vendor.example.com/ | Network error: Service Unavailable",
  "",
  "Issues found in 1 input. Find details below.",
  "",
  "📝 Summary",
  "Total        1203",
  "Errors       2",
  "##[error]Error: Process completed with exit code 2.",
);
const LYCHEE_404 = tail(
  "##[group]Run lycheeverse/lychee-action@v2",
  "[404] https://example.com/docs/new-page | Failed: Network error: Not Found",
  "",
  "Errors       1",
  "##[error]Error: Process completed with exit code 2.",
);

const GO_ASSERTION = tail(
  "=== RUN   TestQueuePush",
  "    queue_test.go:42: ",
  "        \tError Trace:\t/home/runner/work/app/app/pkg/queue/queue_test.go:42",
  "        \tError:      \tNot equal: ",
  "        \t            \texpected: 3",
  "        \t            \tactual  : 2",
  "--- FAIL: TestQueuePush (0.01s)",
  "FAIL",
  "FAIL\tgithub.com/acme/app/pkg/queue\t0.123s",
  "FAIL",
  "##[error]Process completed with exit code 1.",
);
const GO_FLAKY = tail(
  "=== RUN   TestWatchReconnect",
  "    watch_test.go:88: timed out waiting for the watcher to reconnect",
  "--- FAIL: TestWatchReconnect (30.01s)",
  "FAIL",
  "FAIL\tgithub.com/acme/app/pkg/watch\t31.456s",
  "FAIL",
  "##[error]Process completed with exit code 1.",
);
const GO_ASSERTION_WITH_NETWORK_NOISE = tail(
  "go: downloading github.com/stretchr/testify v1.9.0",
  "go: github.com/some/dep@v1.2.3: Get \"https://proxy.golang.org/github.com/some/dep/@v/v1.2.3.zip\": dial tcp 142.250.0.1:443: i/o timeout",
  "--- FAIL: TestQueuePush (0.01s)",
  "    queue_test.go:42: expected 3, got 2",
  "FAIL\tgithub.com/acme/app/pkg/queue\t0.123s",
);
const GO_COMPILE_ERROR_WITH_NETWORK_NOISE = tail(
  "npm ERR! network request to https://registry.npmjs.org/left-pad failed, reason: connect ETIMEDOUT 104.16.0.1:443",
  "pkg/queue/queue.go:57:12: undefined: Drain",
  "FAIL\tgithub.com/acme/app/pkg/queue [build failed]",
);
const ESLINT_ERROR_WITH_NETWORK_NOISE = tail(
  "request to https://registry.npmjs.org/some-pkg failed, reason: socket hang up",
  "/home/runner/work/app/app/src/widget.ts",
  "  12:5  error  'unused' is assigned a value but never used  @typescript-eslint/no-unused-vars",
  "✖ 1 problem (1 error, 0 warnings)",
);

const RUNNER_LOST = tail("Starting tests", "##[error]The runner has received a shutdown signal. This can happen when the runner service is stopped, or a manually started runner is canceled.", "The operation was canceled.");
const AMBIGUOUS = tail("something went wrong", "exiting", "##[error]Process completed with exit code 137.");

// ---------------------------------------------------------------------------

describe("the classifier's signature table (docs/design-pr-maintain.md §18.1)", () => {
  it("names every row once, in the order it is tried", () => {
    expect(SIGNATURES.map((s) => s.row)).toEqual(["link-real", "link-transient", "base-failure", "touched-failure", "untouched-package", "registry-pull", "dependency-download", "runner-lost", "setup-timeout", "never-started"]);
  });

  describe("environment failures: unrelated", () => {
    it("dependency-download: npm cannot fetch get-uri@8.0.4 in a CheckDeadLinks job's install step", () => {
      const v = classifyJob(job({ ...CHECK_DEAD_LINKS, log: NPM_GET_URI }), files(file("docs/guide.md", ["see https://example.com/guide"])));
      expect(v).toMatchObject({ verdict: "unrelated", row: "dependency-download" });
      expect(v.reason).toContain("Install link checker");
      expect(v.reason).toContain("ETIMEDOUT");
    });

    it("dependency-download: not when the network line is in the job's test step, not a setup step", () => {
      const v = classifyJob(job({ steps: steps("Run tests", "Set up job"), log: NPM_GET_URI }), files(file("docs/x.md")));
      expect(v).toMatchObject({ verdict: "related", row: "ambiguous" });
    });

    it("registry-pull: Docker's pull rate limit (toomanyrequests)", () => {
      expect(classifyJob(job({ steps: steps("Pull the database image", "Set up job"), log: DOCKER_RATE_LIMIT }), files(file("server/a.go")))).toMatchObject({ verdict: "unrelated", row: "registry-pull" });
    });

    it("registry-pull: a TLS handshake timeout while pulling", () => {
      const v = classifyJob(job({ steps: steps("Start services"), log: DOCKER_TLS }), files(file("server/a.go")));
      expect(v).toMatchObject({ verdict: "unrelated", row: "registry-pull" });
      expect(v.reason).toContain("TLS handshake timeout");
    });

    it("registry-pull: the registry closed the connection while docker compose pulled (#1633)", () => {
      const compose = (error: string) => job({ steps: steps("Cluster"), log: tail("WARNING[2027-01-01 19:25:07] collect files error: some collect items failed:", `ERROR[2027-01-01 19:25:07] compose up error: compose up: ${error} `, "##[error]Process completed with exit code 1.") });
      const manifest = "https://ghcr.io/v2/apache/skywalking/e2e-service-consumer/manifests/sha256:3835c78ed470f7b31af640e5621400815f1f3bcb0cfc08a925b35c54dc674a7e";
      const v = classifyJob(compose(`Get "${manifest}": EOF`), files(file("server/a.go")));
      expect(v).toMatchObject({ verdict: "unrelated", row: "registry-pull" });
      expect(v.reason).toContain("ghcr.io/v2/");
      // A missing image is the pull request's to see: it may have changed the tag.
      for (const error of ["manifest unknown", `failed to resolve reference "ghcr.io/apache/x:bad": ghcr.io/apache/x:bad: not found`, `unexpected status from HEAD request to ${manifest}: 404 Not Found`]) {
        expect(classifyJob(compose(error), files(file("server/a.go")))).toMatchObject({ verdict: "related", row: "ambiguous" });
      }
      // An EOF from a service under test is not a registry's.
      expect(classifyJob(compose('Get "http://localhost:17913/api/healthz": EOF, ghcr.io'), files(file("server/a.go")))).toMatchObject({ verdict: "related" });
    });

    it("runner-lost: the runner received a shutdown signal", () => {
      expect(classifyJob(job({ log: RUNNER_LOST }), files(file("a.go")))).toMatchObject({ verdict: "unrelated", row: "runner-lost" });
    });

    it("setup-timeout: the job timed out in its setup step", () => {
      const v = classifyJob(job({ conclusion: "timed_out", steps: [{ name: "Set up job", conclusion: "success" }, { name: "Install dependencies", conclusion: "cancelled" }], log: tail("npm ci", "##[error]The operation was canceled.") }), files(file("a.go")));
      expect(v).toMatchObject({ verdict: "unrelated", row: "setup-timeout" });
    });

    it("setup-timeout: not when a test step timed out", () => {
      const v = classifyJob(job({ conclusion: "timed_out", steps: [{ name: "Set up job", conclusion: "success" }, { name: "Run tests", conclusion: "cancelled" }], log: tail("running", "##[error]The operation was canceled.") }), files(file("a.go")));
      expect(v).toMatchObject({ verdict: "related", row: "ambiguous" });
    });

    it("never-started: no step of the job ran", () => {
      const v = classifyJob(job({ steps: [{ name: "Set up job", conclusion: null }, { name: "Run tests", conclusion: null }], log: undefined }), files(file("a.go")));
      expect(v).toMatchObject({ verdict: "unrelated", row: "never-started" });
    });
  });

  describe("link checks", () => {
    const links = { workflow: "CheckDeadLinks", workflowPath: ".github/workflows/dead-links.yml", job: "check-links", steps: steps("Check links", "Set up job") };

    it("link-transient: a timeout and a 503 on URLs the pull request does not add: unrelated", () => {
      const v = classifyJob(job({ ...links, log: LYCHEE_TRANSIENT }), files(file("docs/guide.md", ["See [the guide](https://example.com/guide)."])));
      expect(v).toMatchObject({ verdict: "unrelated", row: "link-transient" });
      expect(v.reason).toContain("slow.example.org");
    });

    it("link-transient: a transient failure on a URL the pull request adds is the author's", () => {
      const v = classifyJob(job({ ...links, log: LYCHEE_TRANSIENT }), files(file("docs/guide.md", ["See https://slow.example.org/docs/guide for more."])));
      expect(v).toMatchObject({ verdict: "related", row: "link-real" });
      expect(v.reason).toContain("adds");
    });

    it("link-real: a 404 on a URL the pull request adds is related", () => {
      const v = classifyJob(job({ ...links, log: LYCHEE_404 }), files(file("docs/guide.md", ["See https://example.com/docs/new-page."])));
      expect(v).toMatchObject({ verdict: "related", row: "link-real" });
    });

    it("link-real: a 404 on a URL the pull request does not add is a permanent failure, still related", () => {
      expect(classifyJob(job({ ...links, log: LYCHEE_404 }), files(file("docs/guide.md", ["unrelated line"])))).toMatchObject({ verdict: "related", row: "link-real" });
    });

    it("link-real: a transient link failure with the pull request's patch unavailable is related", () => {
      const omitted = file("docs/big.md", [], { patch: null, patchOmitted: true });
      expect(classifyJob(job({ ...links, log: LYCHEE_TRANSIENT }), files(omitted))).toMatchObject({ verdict: "related", row: "link-real" });
      expect(classifyJob(job({ ...links, log: LYCHEE_TRANSIENT }), undefined)).toMatchObject({ verdict: "related", row: "link-real" });
      expect(classifyJob(job({ ...links, log: LYCHEE_TRANSIENT }), { files: [file("a.md")], complete: false })).toMatchObject({ verdict: "related" });
    });

    it("a link report mixing a transient failure and a 404 is related", () => {
      const log = tail("[TIMEOUT] https://slow.example.org/ | Timeout", "[404] https://gone.example.org/page | Failed: Network error: Not Found");
      expect(classifyJob(job({ ...links, log }), files(file("README.md")))).toMatchObject({ verdict: "related", row: "link-real" });
    });

    it("markdown-link-check's report shape is read too", () => {
      const log = tail("FILE: docs/a.md", "  [✖] https://example.org/slow → Status: 0 ETIMEDOUT", "  [✖] https://example.org/busy → Status: 503", "ERROR: 2 dead links found in docs/a.md !");
      expect(classifyJob(job({ ...links, log }), files(file("README.md")))).toMatchObject({ verdict: "unrelated", row: "link-transient" });
    });
  });

  describe("tests: the job's own work", () => {
    it("touched-failure: an assertion in a package the pull request touches is related", () => {
      const v = classifyJob(job({ log: GO_ASSERTION }), files(file("pkg/queue/queue.go", ["x := 1"])), { failedTests: [] });
      expect(v).toMatchObject({ verdict: "related", row: "touched-failure" });
      expect(v.reason).toContain("pkg/queue");
    });

    it("base-failure: a flaky test that also failed on the base branch is unrelated", () => {
      const v = classifyJob(job({ log: GO_FLAKY }), files(file("docs/readme.md", ["x"])), { failedTests: ["TestWatchReconnect"] });
      expect(v).toMatchObject({ verdict: "unrelated", row: "base-failure" });
      expect(v.reason).toContain("TestWatchReconnect");
    });

    it("base-failure outranks a touched package: a test that fails on the base without the change is not the change's", () => {
      const v = classifyJob(job({ log: GO_FLAKY }), files(file("pkg/watch/watch.go", ["x"])), { failedTests: ["TestWatchReconnect"] });
      expect(v).toMatchObject({ verdict: "unrelated", row: "base-failure" });
    });

    it("asks for the base's failure before deciding a failing test", () => {
      expect(classifyJob(job({ log: GO_FLAKY }), files(file("docs/readme.md")))).toMatchObject({ needsBase: true, verdict: "related" });
    });

    it("untouched-package: a failing package the pull request changes nothing in, with no dependency or build file changed", () => {
      const v = classifyJob(job({ log: GO_FLAKY }), files(file("docs/readme.md", ["x"]), file("pkg/other/a.go")), { failedTests: [] });
      expect(v).toMatchObject({ verdict: "unrelated", row: "untouched-package" });
    });

    it("untouched-package: not when the pull request changes go.mod, a build file or CI configuration", () => {
      for (const path of ["go.mod", "Makefile", ".github/workflows/ci.yml", "package.json", "scripts/build.sh"]) {
        expect(classifyJob(job({ log: GO_FLAKY }), files(file(path)), { failedTests: [] }), path).toMatchObject({ verdict: "related", row: "ambiguous" });
      }
    });

    it("untouched-package: not when the file list is incomplete", () => {
      expect(classifyJob(job({ log: GO_FLAKY }), { files: [file("docs/a.md")], complete: false }, { failedTests: [] })).toMatchObject({ verdict: "related" });
    });
  });

  describe("an environment signature never overrides the job's own work", () => {
    it("an assertion with a go proxy timeout in the same log is judged by the assertion: related when the package is touched", () => {
      const v = classifyJob(job({ steps: steps("Install dependencies") , log: GO_ASSERTION_WITH_NETWORK_NOISE }), files(file("pkg/queue/queue.go")), { failedTests: [] });
      expect(v).toMatchObject({ verdict: "related", row: "touched-failure" });
    });

    it("a compile error with an npm network line stays related, however the step is named", () => {
      const v = classifyJob(job({ steps: steps("Install and build"), log: GO_COMPILE_ERROR_WITH_NETWORK_NOISE }), files(file("pkg/queue/queue.go")), { failedTests: [] });
      expect(v.verdict).toBe("related");
      expect(v.row).not.toBe("dependency-download");
    });

    it("a lint error with a socket hang up is not a dependency-download failure", () => {
      const v = classifyJob(job({ steps: steps("Install and lint"), log: ESLINT_ERROR_WITH_NETWORK_NOISE }), files(file("src/widget.ts")), { failedTests: [] });
      expect(v.verdict).toBe("related");
      expect(v.row).not.toBe("dependency-download");
    });

    it("a transient link failure beside a compile error in the job's own work is related", () => {
      const log = tail("[TIMEOUT] https://slow.example.org/ | Timeout", "src/widget.ts(12,5): error TS2304: Cannot find name 'Drain'.");
      const v = classifyJob(job({ workflow: "CheckDeadLinks", job: "check-links", log }), files(file("README.md", ["x"])), { failedTests: [] });
      expect(v.verdict).toBe("related");
      expect(v.row).not.toBe("link-transient");
    });

    it("a test that fails on the base does not excuse a compile error in the same job", () => {
      const log = tail("pkg/queue/queue.go:57:12: undefined: Drain", "--- FAIL: TestWatchReconnect (30.01s)", "FAIL\tgithub.com/acme/app/pkg/watch\t31.456s");
      const v = classifyJob(job({ log }), files(file("docs/readme.md", ["x"])), { failedTests: ["TestWatchReconnect"] });
      expect(v.verdict).toBe("related");
      expect(v.row).not.toBe("base-failure");
    });

    it("a changed file at the repository root may be the failing package: not untouched", () => {
      const log = tail("--- FAIL: TestQueuePush (0.01s)", "FAIL\tgithub.com/acme/app\t0.123s");
      expect(classifyJob(job({ log }), files(file("queue.go", ["x"])), { failedTests: [] })).toMatchObject({ verdict: "related" });
      // A root documentation file changes no package.
      expect(classifyJob(job({ log }), files(file("README.md", ["x"])), { failedTests: [] })).toMatchObject({ verdict: "unrelated", row: "untouched-package" });
    });

    it("a docker pull error does not excuse a compile error in the same log", () => {
      const log = tail("Error response from daemon: toomanyrequests: rate limit", "pkg/queue/queue.go:57:12: undefined: Drain");
      expect(classifyJob(job({ steps: steps("Build"), log }), files(file("pkg/queue/queue.go")), { failedTests: [] }).verdict).toBe("related");
    });
  });

  describe("ambiguity resolves to related", () => {
    it("a log no row matches", () => {
      expect(classifyJob(job({ log: AMBIGUOUS }), files(file("a.go")))).toMatchObject({ verdict: "related", row: "ambiguous" });
    });

    it("an unreadable log, an expired one and an empty one", () => {
      expect(classifyJob(job({ log: undefined }), files(file("a.go")))).toMatchObject({ verdict: "related", row: "ambiguous" });
      expect(classifyJob(job({ log: "" }), files(file("a.go")))).toMatchObject({ verdict: "related", row: "ambiguous" });
    });

    it("an unreadable file list does not make an own-work failure unrelated", () => {
      expect(classifyJob(job({ log: GO_FLAKY }), undefined, { failedTests: [] })).toMatchObject({ verdict: "related", row: "ambiguous" });
    });
  });
});

describe("the fingerprint (docs/design-pr-maintain.md §18.1)", () => {
  it("is 12 hex, and the same for the same failure at another time, port, address and hash", () => {
    const again = NPM_GET_URI.replaceAll("2026-12-29T01", "2026-12-30T07").replace("104.16.0.1:443", "104.16.9.9:8443").replace("2026-12-29T01_02_00_000Z", "2026-12-30T07_41_11_000Z");
    const a = classifyJob(job({ ...CHECK_DEAD_LINKS, log: NPM_GET_URI }), files(file("a.md")));
    const b = classifyJob(job({ ...CHECK_DEAD_LINKS, log: again }), files(file("a.md")));
    expect(a.fingerprint).toMatch(/^[0-9a-f]{12}$/);
    expect(b.fingerprint).toBe(a.fingerprint);
  });

  it("differs for another job, another step or another error", () => {
    const base = classifyJob(job({ ...CHECK_DEAD_LINKS, log: NPM_GET_URI }), files(file("a.md"))).fingerprint;
    expect(classifyJob(job({ ...CHECK_DEAD_LINKS, job: "other", log: NPM_GET_URI }), files(file("a.md"))).fingerprint).not.toBe(base);
    expect(classifyJob(job({ ...CHECK_DEAD_LINKS, log: NPM_GET_URI.replace("ETIMEDOUT", "ECONNRESET") }), files(file("a.md"))).fingerprint).not.toBe(base);
    expect(classifyJob(job({ ...CHECK_DEAD_LINKS, steps: steps("Install tools", "Set up job"), log: NPM_GET_URI }), files(file("a.md"))).fingerprint).not.toBe(base);
  });
});

describe("a pull request's verdict", () => {
  it("is unrelated only when every failed job is; one related job makes it related", () => {
    const env = job({ ...CHECK_DEAD_LINKS, log: NPM_GET_URI });
    const real = job({ job: "unit", log: GO_ASSERTION });
    const pull = files(file("pkg/queue/queue.go"));
    expect(classify([env], pull).verdict).toBe("unrelated");
    expect(classify([env, real], pull, () => ({ failedTests: [] })).verdict).toBe("related");
    expect(classify([], pull).verdict).toBe("related");
  });

  it("its fingerprint covers every failed job and does not depend on their order", () => {
    const a = job({ ...CHECK_DEAD_LINKS, log: NPM_GET_URI });
    const b = job({ steps: steps("Pull the database image"), log: DOCKER_RATE_LIMIT });
    const pull = files(file("a.md"));
    expect(classify([a, b], pull).fingerprint).toBe(classify([b, a], pull).fingerprint);
    expect(classify([a, b], pull).fingerprint).not.toBe(classify([a], pull).fingerprint);
  });
});
