// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/** Approve under the trust policy (docs/design-pr-maintain.md §13.7): each condition failing alone, and all holding. */
import type { EvidenceRecord, ValidationInput } from "@graphloom/sdk";
import { describe, expect, it } from "vitest";
import { approving, parseMaintainProfile, type NextJob } from "../src/index.js";
import { approvalGate } from "../src/contributor.js";
import type { PullSnapshot } from "../src/evidence.js";
import { approvedValidator } from "../src/validators.js";
import { fixProfile, profileSet } from "./fixture.js";

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const CI = ".github/workflows/ci.yml";

const maintain = (ci: Record<string, unknown> | null) => ({ holds: "label", loop: { author: "maintainer" }, ...(ci !== null ? { ci } : {}) });
const profileWith = (ci: Record<string, unknown> | null = { autoApprove: true, trustedWorkflows: [CI, ".github/workflows/lint.yml"] }, protectedPaths: string[] = ["api/proto", "go.mod"]) =>
  parseMaintainProfile(profileSet(maintain(ci), fixProfile({ protectedPaths })));

function pull(fields: Partial<PullSnapshot> = {}): PullSnapshot {
  return {
    number: 7, title: "Fix the widget", body: "", state: "open", merged: false, draft: false, url: "", headRef: "fix", headSha: HEAD,
    headRepository: "fork/widget", baseRef: "main", baseRepository: "acme/widget", author: "contributor", labels: [], milestone: null,
    maintainerCanModify: true, mergeable: true, mergeableState: "blocked", closes: [], ...fields,
  };
}

const HOSTED = `name: CI
on:
  pull_request:
    branches: [main]
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v4
      - uses: ./tools/setup
      - run: |
          ./scripts/test.sh
          make test
  call:
    uses: ./.github/workflows/reusable.yml
`;
const REUSABLE = `on: workflow_call
jobs:
  inner:
    runs-on: [macos-15]
    steps:
      - run: go test ./...
`;

interface Run { id: number; event?: string; conclusion?: string | null; status?: string; path?: string; headSha?: string; name?: string }
interface World {
  runs: Run[];
  runsComplete?: boolean;
  workflows: Record<string, string | undefined>;
  files: string[];
  filesComplete?: boolean;
  head?: string;
  /** The approve executor's answer per run id (`approved` by default). */
  approve?: Record<number, Array<{ outcome: string; failure?: string; error?: string }>>;
  /** A read that fails, by executor id. */
  failRead?: string;
  /** Commits of the base touching .github/ since the oldest waiting run. */
  baseChanges?: string[];
  /** The run list's total count, when it differs from the runs listed. */
  totalCount?: number;
}

const world = (over: Partial<World> = {}): World => ({
  runs: [{ id: 11, name: "CI" }],
  workflows: { [CI]: HOSTED, ".github/workflows/reusable.yml": REUSABLE, ".github/workflows/lint.yml": "jobs:\n  lint:\n    runs-on: windows-latest\n" },
  files: ["server/widget.go", "server/widget_test.go"],
  ...over,
});

let seq = 0;
function record(executorId: string, github: Record<string, unknown> | undefined, failure?: string): EvidenceRecord[] {
  const operationId = `op-${++seq}`;
  const producer = { operationId, stageId: "approve", purpose: "diagnostic", readOnly: false, kind: "command", executorId };
  const out: EvidenceRecord[] = [];
  if (github !== undefined) out.push({ ref: `ev-${seq}-a`, kind: "other", payload: { github, producer } });
  if (failure !== undefined) out.push({ ref: `ev-${seq}-f`, kind: "other", payload: { producer, executorFailure: { operationId, stageId: "approve", attempt: 1, status: "failed", summary: failure } } });
  return out;
}

/** Answer each job Approve asks for from the world, until it decides; the jobs it sent and the decision. */
function drive(w: World, profile = profileWith(), granted = true, p = pull(), afterUpdate = false) {
  let evidence: EvidenceRecord[] = [];
  const jobs: NextJob[] = [];
  const tries = new Map<number, number>();
  for (let i = 0; i < 60; i += 1) {
    const state = approving(evidence, p, profile, undefined, granted, afterUpdate);
    if (state.kind !== "job") return { state, jobs, evidence };
    const job = state.job;
    jobs.push(job);
    const id = job.executorId.replace("graphloom.github/", "");
    if (w.failRead === id) { evidence = [...evidence, ...record(job.executorId, undefined, `${id} failed: 502`)]; continue; }
    switch (id) {
      case "list-workflow-runs":
        evidence = [...evidence, ...record(job.executorId, { items: w.runs.map((r) => ({ id: r.id, name: r.name ?? "CI", event: r.event ?? "pull_request", status: r.status ?? "completed", conclusion: r.conclusion === undefined ? "action_required" : r.conclusion, path: r.path ?? CI, headSha: r.headSha ?? HEAD, createdAt: "2026-12-01T00:00:00Z" })), totalCount: w.totalCount ?? w.runs.length, page: { complete: w.runsComplete ?? true } })];
        break;
      case "get-file": {
        const path = String(job.input.path);
        const text = w.workflows[path];
        evidence = [...evidence, ...record(job.executorId, { item: text === undefined ? { found: false, path, ref: job.input.ref, reason: "not-found" } : { found: true, path, ref: job.input.ref, text } })];
        break;
      }
      case "list-commits":
        evidence = [...evidence, ...record(job.executorId, { items: (w.baseChanges ?? []).map((sha) => ({ sha })), page: { complete: true } })];
        break;
      case "list-pull-files":
        evidence = [...evidence, ...record(job.executorId, { items: w.files.map((path) => ({ path, previousPath: null })), page: { complete: w.filesComplete ?? true } })];
        break;
      case "get-pull":
        evidence = [...evidence, ...record(job.executorId, { item: { number: 7, state: "open", head: { sha: w.head ?? HEAD } } })];
        break;
      case "approve-workflow-run": {
        const runId = Number(job.input.runId);
        const n = tries.get(runId) ?? 0;
        tries.set(runId, n + 1);
        const answer = w.approve?.[runId]?.[n] ?? { outcome: "approved" };
        evidence = [...evidence, ...record(job.executorId, { operation: "approve-workflow-run", outcome: answer.outcome, target: { runId, expectedHead: job.input.expectedHead }, ...(answer.error !== undefined ? { error: answer.error } : {}) }, answer.failure)];
        break;
      }
      default:
        throw new Error(`unexpected job ${id}`);
    }
  }
  throw new Error("Approve did not decide");
}
/** The operator resumed after a failure, `before` it: the graph drops it, asks again and settles; what Approve's evidence is then. */
function resumedWith(evidence: EvidenceRecord[], executorId: string, failure: string): EvidenceRecord[] {
  const at = evidence.findIndex((r) => (r.payload as { producer: { executorId: string } }).producer.executorId === executorId);
  return [...evidence.slice(0, at), ...record(executorId, undefined, failure), ...evidence.slice(at)];
}
const approvals = (jobs: NextJob[]) => jobs.filter((j) => j.executorId === "graphloom.github/approve-workflow-run");

describe("Approve: every condition holds", () => {
  it("reads the runs, the trusted workflows from the base branch (and the reusable ones they call), the whole diff and the pull request again, then approves each waiting run bound to the head", () => {
    const { state, jobs } = drive(world({ runs: [{ id: 12 }, { id: 11 }, { id: 13, conclusion: "success" }] }));
    expect(state).toMatchObject({ kind: "done", outcome: "approved", reason: expect.stringContaining("approved the 2 waiting workflow run(s)") });
    expect(jobs.map((j) => j.executorId.replace("graphloom.github/", ""))).toEqual(["list-workflow-runs", "get-file", "get-file", "list-commits", "list-pull-files", "get-pull", "approve-workflow-run", "approve-workflow-run"]);
    expect(jobs.filter((j) => j.executorId.endsWith("get-file")).map((j) => j.input)).toEqual([
      { owner: "acme", repo: "widget", path: CI, ref: "main" },
      { owner: "acme", repo: "widget", path: ".github/workflows/reusable.yml", ref: "main" },
    ]);
    expect(approvals(jobs).map((j) => j.input)).toEqual([
      { owner: "acme", repo: "widget", runId: 11, expectedHead: HEAD, idempotencyKey: "approve-11" },
      { owner: "acme", repo: "widget", runId: 12, expectedHead: HEAD, idempotencyKey: "approve-12" },
    ]);
    expect(jobs.every((j) => j.onFailure === "return" && j.stageId === "approve")).toBe(true);
    expect(jobs.find((j) => j.executorId.endsWith("list-pull-files"))!.input).toMatchObject({ perPage: 100, maxPages: 10 });
  });

  it("leaves a waiting run of another head alone, and with none of this head waiting there is nothing to approve", () => {
    const { state, jobs } = drive(world({ runs: [{ id: 11 }, { id: 20, headSha: OTHER }] }));
    expect(state).toMatchObject({ kind: "done", outcome: "approved", reason: expect.stringContaining("1 waiting run(s) of another head left alone") });
    expect(approvals(jobs).map((j) => j.input.runId)).toEqual([11]);
    const none = drive(world({ runs: [{ id: 20, headSha: OTHER }, { id: 21, conclusion: "success" }] }));
    expect(none.state).toMatchObject({ kind: "done", outcome: "nothing-to-approve" });
    expect(none.jobs).toHaveLength(1);
  });

  it("counts a run approved already (reconciled) as approved", () => {
    const { state } = drive(world({ approve: { 11: [{ outcome: "reconciled" }] } }));
    expect(state).toMatchObject({ kind: "done", outcome: "approved", reason: expect.stringContaining("11 (approved already)") });
  });
});

describe("Approve: each condition failing alone holds, naming it, and approves nothing", () => {
  const held = (w: World, profile = profileWith()) => {
    const r = drive(w, profile);
    expect(approvals(r.jobs)).toHaveLength(0);
    expect(r.state.kind).toBe("hold");
    return r.state as Extract<typeof r.state, { kind: "hold" }>;
  };

  it("(1) ci.autoApprove off or absent", () => {
    expect(held(world(), profileWith(null))).toMatchObject({ hold: { id: "approval" }, reason: expect.stringContaining("approval condition 1 fails") });
    expect(held(world(), profileWith({ autoApprove: false, trustedWorkflows: [CI] })).reason).toContain("ci.autoApprove is off");
  });

  it("(2) a pull_request_target run (or workflow_run, or any other event) is never approved, even beside pull_request runs", () => {
    for (const event of ["pull_request_target", "workflow_run", "push", ""]) {
      const h = held(world({ runs: [{ id: 11 }, { id: 12, event }] }));
      expect(h).toMatchObject({ hold: { id: "approval-event" }, reason: expect.stringContaining("approval condition 2 fails") });
      expect(h.reason).toContain("workflow run 12");
    }
  });

  it("(3) a workflow not in ci.trustedWorkflows", () => {
    expect(held(world({ runs: [{ id: 11, path: ".github/workflows/deploy.yml", name: "Deploy" }] }))).toMatchObject({ hold: { id: "approval-workflow" }, reason: expect.stringContaining("workflow run 11 (Deploy, .github/workflows/deploy.yml) is not one of the profile's ci.trustedWorkflows") });
  });

  it("(3) a self-hosted runner, a runner group, an expression or matrix runs-on, a label that is not GitHub-hosted, a remote reusable workflow", () => {
    const cases: Array<[string, RegExp]> = [
      ["jobs:\n  a:\n    runs-on: self-hosted\n", /self-hosted/],
      ["jobs:\n  a:\n    runs-on: [self-hosted, linux]\n", /self-hosted/],
      ["jobs:\n  a:\n    runs-on:\n      group: big\n", /runner group/],
      ["jobs:\n  a:\n    runs-on: ${{ matrix.os }}\n    strategy:\n      matrix: ${{ fromJSON(needs.setup.outputs.matrix) }}\n", /matrix is not a literal mapping/],
      ["jobs:\n  a:\n    runs-on: ${{ github.event.inputs.runner }}\n", /expression GraphLoom does not resolve/],
      ["jobs:\n  a:\n    runs-on: ${{ matrix.os }}\n    strategy:\n      matrix:\n        os: [ubuntu-latest, self-hosted]\n", /can be "self-hosted"/],
      ["jobs:\n  a:\n    runs-on: ubuntu-24.04-16core\n", /not a GitHub-hosted runner label/],
      ["jobs:\n  a:\n    steps: []\n", /names no runs-on/],
      ["jobs:\n  a:\n    uses: octo/shared/.github/workflows/build.yml@v1\n", /not a workflow of this repository/],
      ["jobs:\n  a:\n    uses: ./.github/workflows/reusable.yml@main\n", /not a workflow of this repository/],
      ["defaults: &d\n  runs-on: ubuntu-latest\njobs:\n  a: *d\n", /cannot be read/],
      ["on: push\n", /no jobs mapping/],
    ];
    for (const [text, why] of cases) {
      const h = held(world({ workflows: { [CI]: text } }));
      expect(h.hold.id, text).toBe("approval-runner");
      expect(h.reason, text).toMatch(/approval condition 3 fails/);
      expect(h.reason, text).toMatch(why);
    }
  });

  it("(3) a runs-on of exactly a matrix expression is resolved against the base file's literal matrix: every combination, include-added ones, exclude, || fallback", () => {
    const job = (runsOn: string, matrix: string) => `jobs:\n  a:\n    runs-on: ${runsOn}\n    strategy:\n      matrix:\n${matrix}`;
    const approved = (text: string) => expect(drive(world({ workflows: { [CI]: text } })).state, text).toMatchObject({ kind: "done", outcome: "approved" });
    const holds = (text: string, why: RegExp) => {
      const r = drive(world({ workflows: { [CI]: text } }));
      expect(r.state, text).toMatchObject({ kind: "hold", hold: { id: "approval-runner" } });
      expect((r.state as { reason: string }).reason, text).toMatch(why);
      expect(approvals(r.jobs)).toHaveLength(0);
    };
    // A key with a literal list; include entries that only add keys; a nested path.
    approved(job("${{ matrix.os }}", "        os: [ubuntu-24.04, macos-latest, windows-latest]\n        go: ['1.25', '1.26']\n"));
    approved(job("${{ matrix.os }}", "        include:\n          - os: ubuntu-24.04\n            container: true\n          - os: macos-latest\n"));
    approved(job("${{ matrix.test.runner }}", "        test:\n          - name: a\n            runner: ubuntu-24.04\n          - name: b\n            runner: ubuntu-24.04-arm\n"));
    // An include entry that fits no combination adds one: its label counts.
    holds(job("${{ matrix.os }}", "        os: [ubuntu-latest]\n        arch: [x64]\n        include:\n          - os: self-hosted\n            arch: arm\n"), /can be "self-hosted"/);
    // An include entry that fits adds a key every fitting combination takes; a combination it misses lacks it.
    holds(job("${{ matrix.runner }}", "        os: [linux, mac]\n        include:\n          - os: linux\n            runner: ubuntu-latest\n"), /no value in some matrix combination and no fallback/);
    approved(job("${{ matrix.runner || 'ubuntu-latest' }}", "        os: [linux, mac]\n        include:\n          - os: linux\n            runner: ubuntu-24.04-arm\n"));
    // exclude only removes: the excluded self-hosted combination is gone.
    approved(job("${{ matrix.os }}", "        os: [ubuntu-latest, self-hosted]\n        exclude:\n          - os: self-hosted\n"));
    // The e2e.yml form: a nested key some entries lack, with an allowed fallback; a fallback that is not allowed holds.
    approved(job("${{ matrix.test.runs-on || 'ubuntu-24.04' }}", "        test:\n          - name: Storage\n          - name: Cluster\n            runs-on: ubuntu-24.04\n"));
    holds(job("${{ matrix.test.runs-on || 'self-hosted' }}", "        test:\n          - name: Storage\n"), /fallback of runs-on/);
    holds(job("${{ matrix.test.runs-on || 'ubuntu-24.04' }}", "        test:\n          - name: Big\n            runs-on: ubuntu-24.04-16core\n"), /can be "ubuntu-24.04-16core"/);
    // Not fully literal: fromJSON, an expression inside the matrix, no matrix, an expression in an array, other forms.
    holds(job("${{ matrix.os }}", "        os: ${{ fromJSON(inputs.oses) }}\n"), /not fully literal/);
    holds(job("${{ matrix.os }}", "        os: [ubuntu-latest, '${{ inputs.os }}']\n"), /not fully literal/);
    holds("jobs:\n  a:\n    runs-on: ${{ matrix.os }}\n", /matrix is not a literal mapping/);
    holds(job("[\"${{ matrix.os }}\"]", "        os: [ubuntu-latest]\n"), /expression/);
    holds(job("${{ matrix.os == 'a' && 'ubuntu-latest' || 'macos-latest' }}", "        os: [a]\n"), /does not resolve/);
    holds("jobs:\n  a:\n    runs-on:\n      group: ${{ matrix.g }}\n", /runner group/);
  });

  it("(3) a reusable workflow's runs-on from inputs resolves only when every caller passes a literal allowed label (or the fallback applies)", () => {
    const callee = "on:\n  workflow_call:\n    inputs:\n      runner:\n        type: string\njobs:\n  t:\n    runs-on: ${{ inputs.runner }}\n";
    const caller = (...withs: string[]) => `jobs:\n${withs.map((w, i) => `  c${i}:\n    uses: ./.github/workflows/reusable.yml\n${w}`).join("")}`;
    const run = (callerText: string, calleeText = callee) => drive(world({ workflows: { [CI]: callerText, ".github/workflows/reusable.yml": calleeText } })).state;
    expect(run(caller("    with:\n      runner: ubuntu-24.04\n", "    with:\n      runner: macos-15\n"))).toMatchObject({ kind: "done", outcome: "approved" });
    expect(run(caller("    with:\n      runner: ubuntu-24.04\n", "    with:\n      runner: self-hosted\n"))).toMatchObject({ kind: "hold", reason: expect.stringContaining('can be "self-hosted"') });
    expect(run(caller("    with:\n      runner: ${{ matrix.os }}\n"))).toMatchObject({ kind: "hold", reason: expect.stringContaining("an expression") });
    expect(run(caller("    with:\n      other: x\n"))).toMatchObject({ kind: "hold", reason: expect.stringContaining("no value in some caller") });
    expect(run(caller("    with:\n      other: x\n"), callee.replace("${{ inputs.runner }}", "${{ inputs.runner || 'ubuntu-latest' }}"))).toMatchObject({ kind: "done", outcome: "approved" });
  });

  it("(3) a local reusable workflow is judged the same way, recursively, bounded in depth; a missing or unreadable workflow file holds", () => {
    const nested = (n: number): Record<string, string> => Object.fromEntries(Array.from({ length: n }, (_, i) => [`.github/workflows/l${i}.yml`, i + 1 < n ? `jobs:\n  next:\n    uses: ./.github/workflows/l${i + 1}.yml\n` : "jobs:\n  leaf:\n    runs-on: ubuntu-latest\n"]));
    const ok = drive(world({ runs: [{ id: 11, path: ".github/workflows/l0.yml" }], workflows: nested(4) }), profileWith({ autoApprove: true, trustedWorkflows: [".github/workflows/l0.yml"] }));
    expect(ok.state).toMatchObject({ kind: "done", outcome: "approved" });
    const deep = held(world({ runs: [{ id: 11, path: ".github/workflows/l0.yml" }], workflows: nested(5) }), profileWith({ autoApprove: true, trustedWorkflows: [".github/workflows/l0.yml"] }));
    expect(deep.reason).toMatch(/nested deeper than 4 levels/);
    expect(held(world({ workflows: { [CI]: HOSTED, ".github/workflows/reusable.yml": "jobs:\n  x:\n    runs-on: self-hosted\n" } })).reason).toMatch(/reusable\.yml job x: it runs on a self-hosted runner/);
    expect(held(world({ workflows: {} })).reason).toMatch(/is not a workflow file on main \(not-found\)/);
    expect(held(world({ failRead: "get-file" }))).toMatchObject({ hold: { id: "approval-unread" }, reason: expect.stringContaining("could not be read from main") });
  });

  it("(4) a change under .github/, under a protected path, in a local action the workflows use, or named by their scripts", () => {
    const cases: Array<[string[], RegExp]> = [
      [[".github/workflows/ci.yml"], /under \.github\//],
      [[".github/dependabot.yml"], /under \.github\//],
      [["go.mod"], /protected path go\.mod/],
      [["api/proto/v1/x.proto"], /protected path api\/proto/],
      [["tools/setup/action.yml"], /local action \.\/tools\/setup/],
      [["scripts/test.sh"], /run: script names/],
    ];
    for (const [files, why] of cases) {
      const h = held(world({ files: ["server/widget.go", ...files] }));
      expect(h.hold.id).toBe("approval-diff");
      expect(h.reason).toMatch(/approval condition 4 fails/);
      expect(h.reason).toMatch(why);
    }
    expect(held(world({ filesComplete: false })).reason).toMatch(/more files than one read returns/);
    // A file whose name only contains a scripted path is not that path.
    expect(drive(world({ files: ["scripts/test.sh.orig"] })).state).toMatchObject({ kind: "done", outcome: "approved" });
  });

  it("(4) ci.protectedPaths replaces fix.protectedPaths for this check only (0.13.1); .github and what the workflows run hold whatever it says", () => {
    const trusted = [CI, ".github/workflows/lint.yml"];
    const withList = (protectedPaths?: string[]) => profileWith({ autoApprove: true, trustedWorkflows: trusted, ...(protectedPaths !== undefined ? { protectedPaths } : {}) });
    const protoOnly = world({ files: ["server/widget.go", "api/proto/v1/x.proto"] });
    // Unset: the fix profile's list applies, as before.
    expect(held(protoOnly, withList()).reason).toMatch(/protected path api\/proto/);
    // Set without api/proto: an api/proto-only change is approved.
    expect(drive(protoOnly, withList(["go.mod", "go.sum", ".github"])).state).toMatchObject({ kind: "done", outcome: "approved" });
    // Set with go.mod: still held; and a list that omits go.mod does not hold it (the fix list no longer applies).
    expect(held(world({ files: ["go.mod"] }), withList(["go.mod"])).reason).toMatch(/protected path go\.mod/);
    expect(drive(world({ files: ["go.mod"] }), withList(["api/proto"])).state).toMatchObject({ kind: "done", outcome: "approved" });
    // .github, a local action and a named script hold even with an empty list.
    for (const [file, why] of [[".github/workflows/ci.yml", /under \.github\//], ["tools/setup/action.yml", /local action/], ["scripts/test.sh", /run: script names/]] as const) {
      expect(held(world({ files: [file] }), withList([])).reason).toMatch(why);
    }
  });

  it("(5) the pull request moved past the inspected head: superseded, nothing written", () => {
    const r = drive(world({ head: OTHER }));
    expect(r.state).toMatchObject({ kind: "done", outcome: "superseded", reason: expect.stringContaining("nothing was approved") });
    expect(approvals(r.jobs)).toHaveLength(0);
  });

  it("(5) a run list that is not complete (by its pages, or by GitHub's total count) holds: not every run can be bound", () => {
    expect(held(world({ runsComplete: false })).reason).toMatch(/more workflow runs than one read returns/);
    expect(held(world({ totalCount: 1500 })).reason).toMatch(/more workflow runs than one read returns/);
  });

  it("(3) the base changed .github/ after the oldest waiting run was created: what was read may not be what it runs", () => {
    const r = drive(world({ baseChanges: ["c".repeat(40)] }));
    expect(r.state).toMatchObject({ kind: "hold", hold: { id: "approval-runner" }, reason: expect.stringContaining("changed .github/ (cccccccccccc) after the oldest waiting run was created") });
    expect(r.jobs.find((j) => j.executorId.endsWith("list-commits"))!.input).toMatchObject({ ref: "main", path: ".github", since: "2026-12-01T00:00:00Z" });
    expect(approvals(r.jobs)).toHaveLength(0);
  });

  it("(3) the depth bound holds on every call chain, also one reaching a file read already", () => {
    const wf: Record<string, string> = {
      ".github/workflows/l0.yml": "jobs:\n  z:\n    uses: ./.github/workflows/z.yml\n  b:\n    uses: ./.github/workflows/l1.yml\n",
      ".github/workflows/l1.yml": "jobs:\n  c:\n    uses: ./.github/workflows/l2.yml\n",
      ".github/workflows/l2.yml": "jobs:\n  d:\n    uses: ./.github/workflows/l3.yml\n",
      ".github/workflows/l3.yml": "jobs:\n  z:\n    uses: ./.github/workflows/z.yml\n",
      ".github/workflows/z.yml": "jobs:\n  leaf:\n    runs-on: ubuntu-latest\n",
    };
    const r = drive(world({ runs: [{ id: 11, path: ".github/workflows/l0.yml" }], workflows: wf }), profileWith({ autoApprove: true, trustedWorkflows: [".github/workflows/l0.yml"] }));
    expect(r.state).toMatchObject({ kind: "hold", reason: expect.stringContaining("nested deeper than 4 levels") });
  });

  it("(4) a local action at the repository's root holds every change; one that leaves the repository is not provable", () => {
    const root = drive(world({ workflows: { [CI]: "jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: ./\n" } }));
    expect(root.state).toMatchObject({ kind: "hold", hold: { id: "approval-diff" }, reason: expect.stringContaining("local action ./") });
    const dotted = drive(world({ files: ["ci-action/action.yml"], workflows: { [CI]: "jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: ./actions/../ci-action\n" } }));
    expect(dotted.state).toMatchObject({ kind: "hold", reason: expect.stringContaining("local action ./ci-action") });
    const out = drive(world({ workflows: { [CI]: "jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: ./../x\n" } }));
    expect(out.state).toMatchObject({ kind: "hold", hold: { id: "approval-runner" }, reason: expect.stringContaining("leaves the repository") });
  });

  it("(4) a script path split by an escaped line break in a double-quoted scalar is still named", () => {
    const r = drive(world({ files: ["ci/check.sh"], workflows: { [CI]: 'jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: "./ci/\\\n          check.sh"\n' } }));
    expect(r.state).toMatchObject({ kind: "hold", hold: { id: "approval-diff" }, reason: expect.stringContaining("ci/check.sh") });
  });
});

describe("Approve: the approvals' outcomes", () => {
  it("a run moved to another head when approved ends superseded, approving no more", () => {
    const r = drive(world({ runs: [{ id: 11 }, { id: 12 }], approve: { 11: [{ outcome: "superseded" }] } }));
    expect(r.state).toMatchObject({ kind: "done", outcome: "superseded" });
    expect(approvals(r.jobs)).toHaveLength(1);
  });

  it("an approval GitHub refused holds, naming it and what was approved before", () => {
    const r = drive(world({ runs: [{ id: 11 }, { id: 12 }], approve: { 12: [{ outcome: "refused", failure: "GitHub refused approving workflow run 12: 403", error: "returned 403: Resource not accessible by integration" }] } }));
    expect(r.state).toMatchObject({ kind: "hold", hold: { id: "approval-refused" }, reason: expect.stringContaining("Resource not accessible by integration (approved before: 11)") });
  });

  it("an approval whose outcome stayed unknown is tried once more, then the run stops for the operator", () => {
    const once = drive(world({ approve: { 11: [{ outcome: "ambiguous", failure: "approval of workflow run 11 unknown: 502" }] } }));
    expect(once.state).toMatchObject({ kind: "done", outcome: "approved" });
    expect(approvals(once.jobs)).toHaveLength(2);
    const twice = drive(world({ approve: { 11: [{ outcome: "ambiguous", failure: "unknown: 502" }, { outcome: "ambiguous", failure: "unknown: 503" }] } }));
    expect(twice.state).toMatchObject({ kind: "failed", reason: expect.stringContaining("stayed unknown 2 times") });
  });

  it("without the write grant, holds before approving anything", () => {
    const r = drive(world(), profileWith(), false);
    expect(r.state).toMatchObject({ kind: "hold", hold: { id: "approval-not-enabled" } });
    expect(approvals(r.jobs)).toHaveLength(0);
  });

  it("a read that failed holds (the job returned it)", () => {
    expect(drive(world({ failRead: "list-workflow-runs" })).state).toMatchObject({ kind: "hold", hold: { id: "approval-unread" } });
    expect(drive(world({ failRead: "list-pull-files" })).state).toMatchObject({ kind: "hold", reason: expect.stringContaining("approval condition 4 fails") });
    expect(drive(world({ failRead: "get-pull" })).state).toMatchObject({ kind: "hold", reason: expect.stringContaining("approval condition 5 fails") });
  });
});

describe("Approve after Update (§13.7): the new head's runs, waited for", () => {
  const NEW = "d".repeat(40);
  const after = (w: Partial<World>, profile = profileWith()) => drive(world({ head: NEW, ...w }), profile, true, pull({ headSha: NEW }), true);

  it("asks for the new head's runs in one read that waits (named constants), then approves its waiting runs bound to the new head", () => {
    const { state, jobs } = after({ runs: [{ id: 21, headSha: NEW }, { id: 22, headSha: NEW }, { id: 11, headSha: HEAD }] });
    expect(jobs[0]).toMatchObject({ executorId: "graphloom.github/list-workflow-runs", input: { headSha: NEW, waitMs: 120_000, pollMs: 5_000 }, timeoutMs: 180_000 });
    expect(state).toMatchObject({ kind: "done", outcome: "approved" });
    expect(approvals(jobs).map((j) => [j.input.runId, j.input.expectedHead])).toEqual([[21, NEW], [22, NEW]]);
  });

  it("the plain read of a head that was not just updated does not wait", () => {
    const { jobs } = drive(world());
    expect(jobs[0]!.input).not.toHaveProperty("waitMs");
    expect(jobs[0]!).not.toHaveProperty("timeoutMs");
  });

  it("no run of the new head within the wait ends no-runs, with nothing approved", () => {
    const { state, jobs } = after({ runs: [{ id: 11, headSha: HEAD }] });
    expect(state).toMatchObject({ kind: "done", outcome: "no-runs" });
    expect(approvals(jobs)).toEqual([]);
    expect(jobs).toHaveLength(1);
  });

  it("runs that are not waiting (CI started on its own) end nothing-to-approve, with nothing approved", () => {
    const { state, jobs } = after({ runs: [{ id: 21, headSha: NEW, conclusion: null, status: "in_progress" }] });
    expect(state).toMatchObject({ kind: "done", outcome: "nothing-to-approve" });
    expect(approvals(jobs)).toEqual([]);
  });

  it("a pull request that moved again after the update ends superseded, with nothing approved", () => {
    const { state, jobs } = after({ runs: [{ id: 21, headSha: NEW }], head: "e".repeat(40) });
    expect(state).toMatchObject({ kind: "done", outcome: "superseded" });
    expect(approvals(jobs)).toEqual([]);
  });

  it("every trust condition still holds on the new head: a run of an untrusted workflow or event, a protected change, holds naming it", () => {
    const untrusted = after({ runs: [{ id: 21, headSha: NEW, path: ".github/workflows/other.yml" }] });
    expect(untrusted.state).toMatchObject({ kind: "hold", hold: { id: "approval-workflow", reason: expect.stringContaining(NEW.slice(0, 12)) } });
    const event = after({ runs: [{ id: 21, headSha: NEW, event: "pull_request_target" }] });
    expect(event.state).toMatchObject({ kind: "hold", hold: { id: "approval-event" } });
    const protectedChange = after({ runs: [{ id: 21, headSha: NEW }], files: ["server/widget.go", "go.mod"] });
    expect(protectedChange.state).toMatchObject({ kind: "hold", hold: { id: "approval-diff" } });
    const off = drive(world({ head: NEW, runs: [{ id: 21, headSha: NEW }] }), profileWith(null), true, pull({ headSha: NEW }), true);
    expect(off.state).toMatchObject({ kind: "hold", hold: { id: "approval" } });
    for (const r of [untrusted, event, protectedChange, off]) expect(approvals(r.jobs)).toEqual([]);
  });

  it("a refused approval holds, as before", () => {
    const { state } = after({ runs: [{ id: 21, headSha: NEW }], approve: { 21: [{ outcome: "refused", error: "403" }] } });
    expect(state).toMatchObject({ kind: "hold", hold: { id: "approval-refused" } });
  });
});

describe("ci.approveBeforeReview: CI runs before any review (docs/design-pr-maintain.md §17.3)", () => {
  const profile = (ci: Record<string, unknown>) => parseMaintainProfile(profileSet({ ...maintain({ autoApprove: true, trustedWorkflows: [CI], ...ci }), update: { scope: "all" } }));
  const noApproval = { inForce: false, read: true, text: "maintainer has not approved it" };
  const pull = { number: 7, author: "contributor" } as unknown as PullSnapshot;
  it("under update.scope all a plain Approve waits for the maintainer's approval, unless approveBeforeReview", () => {
    expect(approvalGate([], pull, profile({}), "plain", noApproval)).toMatchObject({ kind: "closed", text: "maintainer has not approved it" });
    expect(approvalGate([], pull, profile({ approveBeforeReview: true }), "plain", noApproval)).toEqual({ kind: "open" });
  });
  it("a push or an update still needs the approval in force: it replaces the head", () => {
    expect(approvalGate([], pull, profile({ approveBeforeReview: true }), "push", noApproval)).toMatchObject({ kind: "closed" });
    expect(approvalGate([], pull, profile({ approveBeforeReview: true }), "update", noApproval)).toMatchObject({ kind: "closed" });
  });
  it("is parsed as a boolean and is off by default", () => {
    expect(profile({}).maintain.ci?.approveBeforeReview).toBeUndefined();
    expect(profile({ approveBeforeReview: true }).maintain.ci?.approveBeforeReview).toBe(true);
    expect(() => profile({ approveBeforeReview: "yes" })).toThrow(/ci.approveBeforeReview must be true or false/);
  });
});

describe("the Approve validator after a branch write (docs/design-pr-maintain.md §13.4, #578)", () => {
  const NEW = "c".repeat(40);
  const config = profileSet({ ...maintain({ autoApprove: true, trustedWorkflows: [CI] }), update: { scope: "all" }, merge: { enabled: false, selfApproval: "committer" } });
  const parsed = parseMaintainProfile(config);
  let op = 0;
  const job = (executorId: string, stageId: string, github: Record<string, unknown> | undefined, failure?: string): EvidenceRecord => {
    const operationId = `v-${++op}`;
    const producer = { operationId, stageId, purpose: "diagnostic", readOnly: true, kind: "command", executorId };
    return { ref: `v-${op}`, kind: "other", payload: { producer, ...(github !== undefined ? { github } : {}), ...(failure !== undefined ? { executorFailure: { operationId, stageId, attempt: 1, status: "failed", summary: failure } } : {}) } };
  };
  type Review = { user: string; state: string; commitId: string; authorAssociation: string };
  const by = (user: string, state = "APPROVED"): Review => ({ user, state, commitId: HEAD, authorAssociation: "MEMBER" });
  const reviews = (stage: string, items: Review[], complete = true) => job("graphloom.github/list-pull-reviews", stage, { items, page: { complete } });
  /** Inspect, Describe and an update that made NEW, for a pull request of `author` with `before` reviews at Describe. */
  const updated = (author: string, before: Review[]): EvidenceRecord[] => [
    job("graphloom.github/get-pull", "inspect", { item: { number: 7, title: "fix: x", body: "", state: "open", draft: false, merged: false, mergeable: true, mergeableState: "behind", head: { sha: HEAD, ref: "fix", repository: "acme/widget" }, base: { ref: "main", repository: "acme/widget" }, user: author, author, labels: ["bug"], milestone: { number: 1, title: "0.9.0" } } }),
    job("graphloom.github/list-labels", "describe", { items: [{ name: "bug" }], page: { complete: true } }),
    job("graphloom.github/list-pull-files", "describe", { items: [{ path: "server/widget.go", previousPath: null }], page: { complete: true } }),
    reviews("describe", before),
    job("graphloom.github/update-pull-branch", "update", { operation: "update-pull-branch", outcome: "updated", newHead: NEW }),
  ];
  const judge = (evidence: EvidenceRecord[]) => approvedValidator.evaluate({ requirementId: "approved", request: `Keep acme/widget#7 at ${HEAD} current.`, config, evidence } as unknown as ValidationInput);
  const contributors = updated("contributor", [by("maintainer")]);

  it("accepts not approving on the reviews Approve read again: dismissed, a request for changes, unread or not all read", () => {
    expect(judge([...contributors, reviews("approve", [by("maintainer", "DISMISSED")])])).toMatchObject({ status: "passed", reason: "CI was not approved: no maintainer approval (maintainer's latest decision is dismissed after the branch write)", evidenceRefs: [`v-${op}`] });
    expect(judge([...contributors, reviews("approve", [by("maintainer", "CHANGES_REQUESTED")])])).toMatchObject({ status: "passed", reason: expect.stringContaining("changes requested after the branch write") });
    expect(judge([...contributors, job("graphloom.github/list-pull-reviews", "approve", undefined, "502")])).toMatchObject({ status: "passed", reason: expect.stringContaining("could not be read again") });
    expect(judge([...contributors, reviews("approve", [by("maintainer")], false)])).toMatchObject({ status: "passed", reason: expect.stringContaining("not all read again") });
  });

  it("accepts nothing without that read: not read again, or an approval that was not in force before the write", () => {
    expect(judge(contributors)).toMatchObject({ status: "failed", reason: expect.stringContaining("was not read again") });
    const never = updated("contributor", []);
    expect(judge(never)).toMatchObject({ status: "failed", reason: expect.stringContaining("CI may not be approved") });
    // A dismissal read in another node is not what Approve judged.
    expect(judge([...contributors, reviews("reapprove", [by("maintainer", "DISMISSED")])])).toMatchObject({ status: "failed" });
  });

  it("does not say CI was not approved when a run was, or may have been; a refused approval changed nothing", () => {
    const gone = reviews("approve", [by("maintainer", "DISMISSED")]);
    const approval = (outcome: string, failure?: string) => job("graphloom.github/approve-workflow-run", "approve", { outcome, target: { runId: 11 } }, failure);
    for (const wrote of [approval("approved"), approval("reconciled"), approval("ambiguous", "unknown")]) expect(judge([...contributors, wrote, gone])).toMatchObject({ status: "failed" });
    expect(judge([...contributors, approval("refused", "403"), gone])).toMatchObject({ status: "passed" });
  });

  it("an approval still in force opens the gate: the runs are read next, not a pass", () => {
    expect(judge([...contributors, reviews("approve", [by("maintainer")])])).toMatchObject({ status: "inconclusive", reason: expect.stringContaining("read the workflow runs") });
  });

  it("names whose approval is gone: the other committer's on the maintainer's own pull request (merge.selfApproval)", () => {
    const own = updated("maintainer", [by("carol")]);
    expect(judge([...own, reviews("approve", [by("carol", "DISMISSED")])])).toMatchObject({ status: "passed", reason: expect.stringContaining("(carol's latest decision is dismissed after the branch write (merge.selfApproval") });
    expect(judge([...own, reviews("approve", [by("carol"), by("dave", "CHANGES_REQUESTED")])])).toMatchObject({ status: "passed", reason: expect.stringContaining("(dave's latest decision is changes requested after the branch write") });
    expect(judge([...own, reviews("approve", [])])).toMatchObject({ status: "passed", reason: expect.stringContaining("no committer's approval is in force after the branch write") });
    // On a contributor's pull request only the maintainer's approval counts, whatever became of another committer's.
    const gate = approvalGate([reviews("approve", [by("carol", "DISMISSED")])], pull({ headSha: NEW }), parsed, "update", { inForce: true, read: true, text: "" });
    expect(gate).toMatchObject({ kind: "closed", text: "maintainer's approval is gone after the branch write" });
  });
});

describe("Approve: a failure a resume tried again does not decide (#585)", () => {
  it("a crashed approval, or a workflow file not read, before the resume: the run ends approved, not held", () => {
    const { state, evidence } = drive(world({ runs: [{ id: 11 }, { id: 12 }] }));
    expect(state).toMatchObject({ kind: "done", outcome: "approved" });
    for (const id of ["graphloom.github/approve-workflow-run", "graphloom.github/get-file"]) {
      expect(approving(resumedWith(evidence, id, "the runner died"), pull(), profileWith())).toMatchObject({ kind: "done", outcome: "approved" });
    }
  });

  it("the latest attempt failing still holds", () => {
    const { evidence } = drive(world());
    const last = evidence.slice(0, -1);
    expect(approving([...last, ...record("graphloom.github/approve-workflow-run", undefined, "the runner died")], pull(), profileWith())).toMatchObject({ kind: "hold", hold: { id: "approval-refused" } });
  });

  it("resumed without the write grant after an unknown outcome: not said to be merely not enabled", () => {
    const { evidence } = drive(world({ approve: { 11: [{ outcome: "ambiguous", failure: "dropped" }, { outcome: "ambiguous", failure: "dropped" }] } }));
    expect(approving(evidence, pull(), profileWith(), () => true, false)).toMatchObject({ kind: "failed", reason: expect.stringContaining("no longer grants") });
  });
});
