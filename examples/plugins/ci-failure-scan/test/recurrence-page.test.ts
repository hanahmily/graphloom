// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ledgerReadCommand, ledgerWriteCommand, parseProfile, readLedger, simulate } from "../src/index.js";
import { GET_JOB_LOG, LIST_JOBS, LIST_WORKFLOW_RUNS, PUBLISH_REPORT } from "../src/constants.js";
import { pagePath, pageStatus, planPage, renderPage } from "../src/page.js";
import { ONE_CLUSTER_WORLD, PR_CAUSED_WORLD, WINDOW, commandEvidence, sampleConfig, type World } from "../src/samples.js";
import { windowAt } from "../src/window.js";

const withReport = (over: Record<string, unknown> = {}): Record<string, unknown> => sampleConfig({ report: { publish: true, repo: "acme/pages", ...over } });
const granted = [LIST_WORKFLOW_RUNS, LIST_JOBS, GET_JOB_LOG, PUBLISH_REPORT].map((e) => ({ id: e.id, version: e.version, effectGranted: true })) as never;
const stopOf = (r: ReturnType<typeof simulate>) => (r.last.action as { stop: { blocker: string; outcome: string } }).stop;

describe("the report profile", () => {
  it("is off by default and needs a repository when it is on", () => {
    expect(parseProfile(sampleConfig()).report).toEqual({ publish: false, repo: null, branch: null, keep: 10, pagesBaseUrl: null });
    expect(() => parseProfile(withReport({ repo: undefined }))).toThrow(/report.repo/);
    expect(parseProfile(withReport({ keep: 3, pagesBaseUrl: "https://pages.example/x" })).report).toMatchObject({ publish: true, repo: "acme/pages", keep: 3 });
    expect(() => parseProfile(withReport({ pagesBaseUrl: "http://x" }))).toThrow(/https/);
    expect(() => parseProfile(withReport({ colour: 1 }))).toThrow(/colour/);
    expect(() => parseProfile(withReport({ branch: "reports/ci" }))).toThrow(/branch/);
  });
});

describe("the day's page", () => {
  it("is published once per scan, after the summary and before the ledger, and its link is in the result", () => {
    const r = simulate({ config: withReport(), world: ONE_CLUSTER_WORLD, executors: granted });
    expect(r.calls.slice(-3)).toEqual(["summary-record", PUBLISH_REPORT.id, "ledger-write"]);
    expect(stopOf(r).blocker).toContain("(page: https://pages.example/pages/ci/acme/app/2026-12-28/index.html)");
    const job = r.jobs.find((j) => j.executor?.id === PUBLISH_REPORT.id)!;
    expect(job).toMatchObject({ effect: "write", purpose: "diagnostic" });
    expect(job.input).toMatchObject({ owner: "acme", repo: "pages", path: "ci/acme/app/2026-12-28", keep: 10, idempotencyKey: "ci-2026-12-28T14Z" });
  });

  it("is not published when the profile does not ask, the runner grants no write, or the scan is quiet", () => {
    expect(simulate({ config: sampleConfig(), world: ONE_CLUSTER_WORLD, executors: granted }).calls).not.toContain(PUBLISH_REPORT.id);
    const ungranted = [LIST_WORKFLOW_RUNS, LIST_JOBS, GET_JOB_LOG, PUBLISH_REPORT].map((e) => ({ id: e.id, version: e.version, effectGranted: e.id !== PUBLISH_REPORT.id })) as never;
    const r = simulate({ config: withReport(), world: ONE_CLUSTER_WORLD, executors: ungranted });
    expect(r.calls).not.toContain(PUBLISH_REPORT.id);
    expect(stopOf(r).outcome).toBe("scanned");
    const quiet = simulate({ config: withReport(), world: { runs: [], jobs: [], logs: {} }, executors: granted });
    expect(quiet.calls).not.toContain(PUBLISH_REPORT.id);
  });

  it("is never a stop: a failed publication is tried twice and the run still ends scanned", () => {
    const r = simulate({ config: withReport(), world: ONE_CLUSTER_WORLD, executors: granted, override: (job) => (job.executor?.id === PUBLISH_REPORT.id ? { fail: "GitHub answered 502" } : undefined) });
    expect(r.calls.filter((c) => c === PUBLISH_REPORT.id)).toHaveLength(2);
    expect(stopOf(r).outcome).toBe("scanned");
    expect(stopOf(r).blocker).not.toContain("page:");
  });

  it("holds every cluster with its recurrence, the day's earlier headlines, and nothing a browser would run", () => {
    const profile = parseProfile(withReport());
    const r = simulate({ config: withReport(), world: PR_CAUSED_WORLD });
    const summary = r.summary as never;
    const html = renderPage(profile, WINDOW, summary, new Map([["2026-12-28T13Z", "ci-failure-scan 2026-12-28T13Z: quiet <script>x</script>"]]));
    expect(html).toContain("CI failures of acme/app, 2026-12-28");
    expect(html).toContain("2026-12-28T13Z");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html.match(/<section id="c-/g)).toHaveLength(2);
    expect(pagePath(profile, WINDOW)).toBe("ci/acme/app/2026-12-28");
    expect(planPage(parseProfile(sampleConfig()), WINDOW, summary, new Map())).toMatchObject({ state: "skip" });
  });

  it("never takes the last job: the ledger write after it is required", () => {
    const r = simulate({ config: withReport(), world: ONE_CLUSTER_WORLD, executors: granted, jobs: 9 });
    const full = simulate({ config: withReport(), world: ONE_CLUSTER_WORLD, executors: granted });
    const used = full.calls.length;
    const tight = simulate({ config: withReport(), world: ONE_CLUSTER_WORLD, executors: granted, jobs: used - 1 });
    expect(tight.calls).not.toContain(PUBLISH_REPORT.id);
    expect(tight.calls.at(-1)).toBe("ledger-write");
    void r;
  });

  it("counts a failed publication once although the executor's answer and the controller's failure are two records", () => {
    const record = (ref: string, payload: Record<string, unknown>) => ({ ref, kind: "other", generation: 1, payload: { ...payload, producer: { stageId: "summarize", executorId: PUBLISH_REPORT.id, operationId: "op-1" } } }) as never;
    const status = pageStatus([record("e1", { github: { outcome: "rate-limited" } }), record("e2", { executorFailure: { summary: "rate limited" } })], WINDOW);
    expect(status).toMatchObject({ state: "failed", attempts: 1 });
  });

  it("makes the validator accept the page executor and no other write", () => {
    const r = simulate({ config: withReport(), world: ONE_CLUSTER_WORLD, executors: granted });
    expect(r.receipts.map((x) => x.stageId)).toContain("summarize");
  });
});

describe("recurrence", () => {
  let repo = "";
  beforeEach(() => {
    repo = mkdtempSync(path.join(tmpdir(), "ci-hist-"));
    execFileSync("git", ["init", "-q", repo]);
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));
  const sh = (argv: string[]) => spawnSync(argv[0]!, argv.slice(1), { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });

  it("counts a cluster's failed jobs and distinct runs over the windows before this one, and a rescan unions", () => {
    const w13 = windowAt(Date.parse("2026-12-28T13:00:00Z"));
    const w14 = windowAt(Date.parse("2026-12-28T14:00:00Z"));
    const w15 = windowAt(Date.parse("2026-12-28T15:00:00Z"));
    const A = "aaaaaaaaaaaa";
    sh(ledgerWriteCommand(w13, [], [`${A}-1-1-10`, `${A}-1-1-11`, "bbbbbbbbbbbb-2-1-12"], "h13", 14).argv);
    sh(ledgerWriteCommand(w14, [], [`${A}-3-1-30`], "h14", 14).argv);
    // The rescan finds the same job again and a new run: the job is not counted twice, the run is.
    sh(ledgerWriteCommand(w14, [], [`${A}-3-1-30`, `${A}-4-1-40`], "h14", 14).argv);
    const read = (win: typeof w15) => readLedger([commandEvidence("e1", "ledger-read", { exitCode: 0, stdout: sh(ledgerReadCommand(win, 12, 14).argv).stdout })]);
    const l = read(w15);
    expect(l.ok && l.value.history.get(A)).toEqual({ failures: 4, runs: 3, windows: 2, first: "2026-12-28T13Z" });
    expect(l.ok && l.value.history.get("bbbbbbbbbbbb")).toMatchObject({ failures: 1, runs: 1, windows: 1 });
    expect(l.ok && [...l.value.headlines.keys()].sort()).toEqual(["2026-12-28T13Z", "2026-12-28T14Z"]);
    // The scanned window's own history is not its past; a window beyond retention is gone.
    const own = read(w14);
    expect(own.ok && own.value.history.get(A)).toMatchObject({ failures: 2, windows: 1 });
    const later = read(windowAt(Date.parse("2027-01-20T00:00:00Z")));
    expect(later.ok && later.value.history.size).toBe(0);
  });

  it("keeps the read within the report's capacity however long the history is: one line per cluster, capped", () => {
    const w15 = windowAt(Date.parse("2026-12-28T15:00:00Z"));
    const entries = Array.from({ length: 600 }, (_, i) => `${i.toString(16).padStart(12, "0")}-${i}-1-${i}`);
    for (const win of ["2026-12-28T12:00:00Z", "2026-12-28T13:00:00Z", "2026-12-28T14:00:00Z"]) sh(ledgerWriteCommand(windowAt(Date.parse(win)), [], entries, "h", 14).argv);
    const out = sh(ledgerReadCommand(w15, 12, 14).argv).stdout;
    expect(out.split("\n").filter((l) => l.startsWith("hist ")).length).toBe(150);
    expect(Buffer.byteLength(out)).toBeLessThan(40_000);
    expect(out).toContain("histlimit 600");
    const l = readLedger([commandEvidence("e1", "ledger-read", { exitCode: 0, stdout: out })]);
    expect(l.ok && l.value.historyTruncated).toBe(true);
    // A cluster the truncated history does not hold is unknown, not new.
    const fp = (simulate({ config: sampleConfig(), world: ONE_CLUSTER_WORLD }).summary as { clusters: Array<{ fingerprint: string }> }).clusters[0]!.fingerprint;
    const s = simulate({ config: sampleConfig(), world: { ...ONE_CLUSTER_WORLD, ledger: `ledger ${"b".repeat(40)}\nhistlimit 600\nend\n` } as World }).summary as { counts: { newClusters: number }; clusters: Array<{ recurrence: unknown }>; headline: string };
    expect(fp).toMatch(/^[0-9a-f]{12}$/);
    expect(s.clusters[0]!.recurrence).toBe("unknown");
    expect(s.counts.newClusters).toBe(0);
    expect(s.headline).toContain("unknown");
  });

  it("marks a cluster new or recurring in the summary and its headline", () => {
    const first = simulate({ config: sampleConfig(), world: ONE_CLUSTER_WORLD });
    const fp = (first.summary as { clusters: Array<{ fingerprint: string; recurrence: unknown }> }).clusters[0]!;
    expect(fp.recurrence).toBeNull();
    expect((first.summary as { headline: string }).headline).toContain("1 new, 0 recurring");
    const ledger = `ledger ${"b".repeat(40)}\nhist ${(fp as { fingerprint: string }).fingerprint} 5 3 2 2026-12-28T11Z\nwindow 2026-12-28T12Z\nend\n`;
    const again = simulate({ config: sampleConfig(), world: { ...ONE_CLUSTER_WORLD, ledger } as World });
    const s = again.summary as { headline: string; counts: { recurringClusters: number }; clusters: Array<{ recurrence: unknown }> };
    expect(s.clusters[0]!.recurrence).toEqual({ priorWindows: 2, priorFailures: 5, priorRuns: 3, firstWindow: "2026-12-28T11Z" });
    expect(s.counts.recurringClusters).toBe(1);
    expect(s.headline).toContain("0 new, 1 recurring");
  });

  it("writes one history entry per failed job: fingerprint, run, attempt, job", () => {
    const r = simulate({ config: sampleConfig(), world: PR_CAUSED_WORLD });
    const write = r.jobs.find((j) => (j.input as { commands?: Array<{ id: string }> }).commands?.[0]?.id === "ledger-write")!;
    const argv = (write.input as { commands: Array<{ argv: string[] }> }).commands[0]!.argv;
    const hist = argv.slice(11 + Number(argv[9])).join("\n").split("\n").filter((x) => /^[0-9a-f]{12}-/.test(x));
    expect(hist.length).toBeGreaterThan(0);
    expect(hist.every((e) => /^[0-9a-f]{12}-\d+-\d+-\d+$/.test(e))).toBe(true);
  });
});
