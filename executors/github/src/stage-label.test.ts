// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import os from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import type { ExecutorDefinition } from "@graphloom/sdk";
import { GITHUB_API_URL_ENV } from "./client.js";
import { executors } from "./executors.js";
import { GITHUB_CREDENTIAL } from "./package.js";
import { startFakeGitHub, type FakeGitHub, type FakePull } from "./testing/fake-github.js";

const TOKEN = "ghp_fake_secret_token_value";
const HEAD = "1".repeat(40);
const STAGES = ["gl:intake-review", "gl:code-review", "gl:awaiting-author", "gl:needs-maintainer", "gl:review-passed"];

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!().catch(() => undefined);
});

interface Output {
  status: "ok" | "failed";
  summary: string;
  evidence?: { kind: string; payload: { github: Record<string, unknown> } }[];
  effects?: "none";
}

async function fake(pull: Partial<FakePull> = {}, repoLabels: string[] = ["bug", "enhancement", ...STAGES]): Promise<FakeGitHub> {
  const server = await startFakeGitHub({ labels: repoLabels, pulls: [{ number: 7, title: "x", state: "open", head: "bob:fix", base: "main", body: "", headSha: HEAD, labels: ["bug"], ...pull }] });
  cleanups.push(() => server.close());
  return server;
}

let opSeq = 0;
async function call(server: FakeGitHub, id: string, input: Record<string, unknown>, token: string | null = TOKEN): Promise<Output> {
  const def = executors.find((e) => e.id === `graphloom.github/${id}`) as ExecutorDefinition | undefined;
  if (!def) throw new Error(`no executor ${id}`);
  if (def.inputSchema && !def.inputSchema(input)) return { status: "failed", summary: `executor ${def.id}: input failed schema validation: ${def.inputProblem?.(input)}` };
  opSeq += 1;
  process.env[GITHUB_API_URL_ENV] = server.baseUrl;
  return (await def.execute(input, { runId: "run-1", operationId: `op-${opSeq}`, generation: 1, worktreePath: os.tmpdir(), artifactDir: os.tmpdir(), credentials: { get: async (name) => (name === GITHUB_CREDENTIAL ? (token ?? undefined) : undefined) } })) as Output;
}

const transition = (server: FakeGitHub, from: string, to: string, over: Record<string, unknown> = {}, token: string | null = TOKEN) =>
  call(server, "transition-stage-label", { owner: "acme", repo: "demo", number: 7, from, to, expectedHead: HEAD, idempotencyKey: "route-7", ...over }, token);
const github = (o: Output): Record<string, unknown> => o.evidence?.[0]?.payload.github ?? {};
const labelsOf = (s: FakeGitHub): string[] => [...(s.pulls[0]!.labels ?? [])].sort();

describe("transition-stage-label", () => {
  it("moves the intake review's stage label to gl:invalid, or to a profile's own gl: label, and nothing else", async () => {
    const server = await fake({ labels: ["bug", "gl:intake-review"] }, ["bug", ...STAGES, "gl:invalid", "gl:rejected"]);
    const out = await transition(server, "gl:intake-review", "gl:invalid", { idempotencyKey: "invalid-7" });
    expect(github(out)).toMatchObject({ outcome: "updated", to: "gl:invalid" });
    expect(labelsOf(server)).toEqual(["bug", "gl:invalid"]);
    const custom = await fake({ labels: ["bug", "gl:intake-review"] }, ["bug", ...STAGES, "gl:rejected"]);
    expect(github(await transition(custom, "gl:intake-review", "gl:rejected", { idempotencyKey: "invalid-7" }))).toMatchObject({ outcome: "updated" });
    expect((await transition(custom, "bug", "gl:invalid")).status).toBe("failed");
    expect((await transition(custom, "gl:intake-review", "invalid")).status).toBe("failed");
  });

  it("is a write and takes only a stage label as from and to", async () => {
    const def = executors.find((e) => e.id === "graphloom.github/transition-stage-label")!;
    expect(def.effect).toBe("write");
    const server = await fake();
    expect((await transition(server, "", "bug")).status).toBe("failed");
    expect((await transition(server, "bug", "gl:code-review")).status).toBe("failed");
    expect((await transition(server, "", "gl:code-review", { expectedHead: "abc" })).status).toBe("failed");
  });

  it("gives a pull request with no stage label its first one, keeping every other label", async () => {
    const server = await fake({ labels: ["bug", "area/server"] }, ["bug", "area/server", ...STAGES]);
    const out = await transition(server, "", "gl:code-review");
    expect(out.status).toBe("ok");
    expect(github(out)).toMatchObject({ outcome: "updated", to: "gl:code-review" });
    expect(labelsOf(server)).toEqual(["area/server", "bug", "gl:code-review"]);
    expect(server.requests.filter((r) => r.method === "PUT" && r.path.endsWith("/labels"))).toHaveLength(1);
  });

  it("removes the stage label when `to` is empty (a run consuming the label that triggered it), once, bound to the head", async () => {
    const server = await fake({ labels: ["bug", "gl:code-review"] });
    const out = await transition(server, "gl:code-review", "");
    expect(out.status).toBe("ok");
    expect(github(out)).toMatchObject({ outcome: "updated", to: "" });
    expect(labelsOf(server)).toEqual(["bug"]);
    // A retry finds no stage label: reconciled, nothing written.
    const again = await transition(server, "gl:code-review", "", { idempotencyKey: "route-8" });
    expect(github(again)).toMatchObject({ outcome: "reconciled" });
    const puts = server.requests.filter((r) => r.method === "PUT" && r.path.endsWith("/labels"));
    expect(puts).toHaveLength(1);
  });

  it("does not remove a label someone else moved, or at another head, and needs a from to remove", async () => {
    const moved = await fake({ labels: ["gl:needs-maintainer"] });
    expect(github(await transition(moved, "gl:code-review", ""))).toMatchObject({ outcome: "moved" });
    expect(labelsOf(moved)).toEqual(["gl:needs-maintainer"]);
    const stale = await fake({ labels: ["gl:code-review"] });
    expect(github(await transition(stale, "gl:code-review", "", { expectedHead: "f".repeat(40) }))).toMatchObject({ outcome: "stale" });
    expect(labelsOf(stale)).toEqual(["gl:code-review"]);
    expect((await transition(stale, "", "")).status).toBe("failed");
  });

  it("replaces the one stage label with the next in a single write: never none, never two", async () => {
    const server = await fake({ labels: ["bug", "gl:awaiting-author"] });
    const out = await transition(server, "gl:awaiting-author", "gl:code-review");
    expect(github(out)).toMatchObject({ outcome: "updated", from: "gl:awaiting-author", to: "gl:code-review" });
    expect(labelsOf(server)).toEqual(["bug", "gl:code-review"]);
    expect(server.requests.filter((r) => r.method !== "GET")).toHaveLength(1);
  });

  it("a retry after the write went through is reconciled, with no write", async () => {
    const server = await fake({ labels: ["bug", "gl:code-review"] });
    const out = await transition(server, "", "gl:code-review");
    expect(github(out)).toMatchObject({ outcome: "reconciled" });
    expect(server.requests.filter((r) => r.method !== "GET")).toHaveLength(0);
  });

  it("a head that moved is stale: no label changes", async () => {
    const server = await fake({ labels: ["bug"], headSha: "2".repeat(40) });
    const out = await transition(server, "", "gl:code-review");
    expect(out.status).toBe("ok");
    expect(github(out)).toMatchObject({ outcome: "stale", head: "2".repeat(40) });
    expect(labelsOf(server)).toEqual(["bug"]);
  });

  it("another graph or a person having moved it is moved: nothing is written, nothing resurrected", async () => {
    const server = await fake({ labels: ["bug", "gl:needs-maintainer"] });
    const out = await transition(server, "gl:awaiting-author", "gl:code-review");
    expect(github(out)).toMatchObject({ outcome: "moved", stageLabels: ["gl:needs-maintainer"] });
    const two = await fake({ labels: ["gl:intake-review", "gl:code-review"] });
    expect(github(await transition(two, "", "gl:awaiting-author"))).toMatchObject({ outcome: "moved" });
    expect(labelsOf(server)).toEqual(["bug", "gl:needs-maintainer"]);
    expect(server.requests.filter((r) => r.method !== "GET")).toHaveLength(0);
  });

  it("creates a stage label the repository lacks, then writes", async () => {
    const server = await fake({ labels: ["bug"] }, ["bug"]);
    const out = await transition(server, "", "gl:intake-review");
    expect(github(out)).toMatchObject({ outcome: "updated" });
    expect(labelsOf(server)).toEqual(["bug", "gl:intake-review"]);
    expect(server.requests.some((r) => r.method === "POST" && r.path.endsWith("/labels") && !r.path.includes("/issues/"))).toBe(true);
  });

  it("a write GitHub refuses (403) or no write credential is a definite failure: nothing was changed", async () => {
    const server = await fake({ labels: ["bug"] });
    server.refuseNext("PUT", "/repos/acme/demo/issues/7/labels", 403);
    const refused = await transition(server, "", "gl:code-review");
    expect(refused).toMatchObject({ status: "failed", effects: "none" });
    expect(labelsOf(server)).toEqual(["bug"]);
    const none = await transition(server, "", "gl:code-review", {}, null);
    expect(none.status).toBe("failed");
    expect(none.summary).toMatch(/credential/);
  });

  it("a connection that drops after the write is confirmed by re-reading; a retry then reconciles", async () => {
    const server = await fake({ labels: ["bug"] });
    server.dropAfterNextWrite();
    const out = await transition(server, "", "gl:code-review");
    expect(github(out)).toMatchObject({ outcome: "updated" });
    expect(labelsOf(server)).toEqual(["bug", "gl:code-review"]);
    expect(github(await transition(server, "", "gl:code-review"))).toMatchObject({ outcome: "reconciled" });
  });
});

describe("list-commit-statuses", () => {
  it("reads the combined state and each context", async () => {
    const server = await fake({ commitStatuses: [{ context: "ci/a", state: "success" }, { context: "ci/b", state: "failure" }] });
    const out = await call(server, "list-commit-statuses", { owner: "acme", repo: "demo", sha: HEAD });
    expect(github(out)).toMatchObject({ state: "failure", totalCount: 2, items: [{ context: "ci/a", state: "success" }, { context: "ci/b", state: "failure" }], complete: true });
  });

  it("says pending with no context when none was ever posted", async () => {
    const server = await fake();
    expect(github(await call(server, "list-commit-statuses", { owner: "acme", repo: "demo", sha: HEAD }))).toMatchObject({ state: "pending", totalCount: 0, items: [] });
  });
});
