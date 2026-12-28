// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DurableRunState } from "@graphloom/controller";
import type { GraphDecision, GraphPlugin, RunView } from "@graphloom/sdk";
import { afterEach, describe, expect, it } from "vitest";
import { exportReplayFixture, readRunState } from "./export.js";
import { loadReplayFixture } from "./fixture.js";
import { replayDecision, replayView } from "./runner.js";
import { createSanitizer, placeholder } from "./sanitize.js";

const FIXTURE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../fixtures/replay/issue-fix-coverage-restate");
const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("the neutralizer", () => {
  const sanitizer = createSanitizer({ replace: [["acme/secret-repo", "example/repo"], ["acme", "example"], ["4711", "1"]] });

  it("keeps structure and turns text under a redacted key into a placeholder", () => {
    const out = sanitizer.value({ number: 4711, item: { title: "Customer outage", body: "dear acme, ...", labels: ["bug"], comments: 0, open: true }, list: [{ body: "x" }, { body: "" }] });
    expect(out).toEqual({
      number: 1,
      item: { title: placeholder("title"), body: placeholder("body"), labels: ["bug"], comments: 0, open: true },
      list: [{ body: placeholder("body") }, { body: "" }],
    });
  });

  it("replaces repository names (longest first), a number as text only as a whole token, emails, tokens and paths", () => {
    expect(sanitizer.text("see acme/secret-repo#4711 and acme/other, digest abc4711def")).toBe("see example/repo#1 and example/other, digest abc4711def");
    expect(sanitizer.text("mail jo.doe@corp.example.com")).toBe("mail user@example.invalid");
    expect(sanitizer.text(`Authorization: Bearer ${"a".repeat(30)} and ghp_${"A1".repeat(15)} and sk-${"z".repeat(24)}`)).toBe("Authorization: [redacted-token] and [redacted-token] and [redacted-token]");
    expect(sanitizer.text("cd /home/jdoe/work && ls /Users/jdoe/x /mnt/d/private-project/src /home/user/ok")).toBe("cd /home/user/work && ls /Users/user/x /work/dir/src /home/user/ok");
  });

  it("turns logins into user-N (equal stay equal), and reads JSON embedded in a string as data", () => {
    const out = sanitizer.value({ items: [{ author: "alice" }, { author: "bob" }, { author: "alice" }], operator: "carol", tail: '{"body":"Private incident details","n":1}', report: "not {json" });
    expect(out).toEqual({ items: [{ author: "user-1" }, { author: "user-2" }, { author: "user-1" }], operator: "user-3", tail: `{"body":"${placeholder("body")}","n":1}`, report: "not {json" });
  });

  it("leaves counters, evidence refs and digests alone when an issue number is replaced", () => {
    const numbers = createSanitizer({ replace: [["12", "1"]] });
    expect(numbers.value({ generation: 12, number: 12, ref: "ev-g2-12-abcdef", op: "op-12-ab", text: "issue #12 and issues/12" })).toEqual({
      generation: 12,
      number: 1,
      ref: "ev-g2-12-abcdef",
      op: "op-12-ab",
      text: "issue #1 and issues/1",
    });
  });

  it("is idempotent, so a second pass finds nothing left to change", () => {
    const once = sanitizer.value({ body: "text", path: "/home/jdoe/a", email: "a@b.io" });
    expect(sanitizer.value(once)).toEqual(once);
  });

  it("keeps a default key readable when a graph's structure reads it", () => {
    const keeps = createSanitizer({ keepKeys: ["request"] });
    expect(keeps.value({ request: "Fix o/r#1.", body: "b" })).toEqual({ request: "Fix o/r#1.", body: placeholder("body") });
  });
});

describe("the export", () => {
  const source = (): DurableRunState => loadReplayFixture(FIXTURE).state;
  const gen1 = (state: DurableRunState) => state.evidence.filter((e) => e.generation === 1);

  it("cuts the evidence at a ref (inclusive) and the state with it", () => {
    const state = source();
    const at = gen1(state)[10]!.ref;
    const { fixture, report } = exportReplayFixture(state, { name: "cut", at });
    // The live stage is the one that produced the evidence at the cut, though Fix was entered in the same generation.
    expect(fixture.state.current).toEqual({ stageId: "triage", attempt: 1 });
    expect(fixture.state.path).toEqual([1]);
    expect(fixture.state.evidence.at(-1)?.ref).toBe(at);
    expect(fixture.state.evidence).toHaveLength(report.evidenceKept);
    expect(report.evidenceDropped).toBe(state.evidence.length - report.evidenceKept);
    const kept = new Set(fixture.state.evidence.map((e) => e.ref));
    expect(fixture.state.receipts.every((r) => r.evidenceRefs.every((ref) => kept.has(ref)))).toBe(true);
    expect(fixture.state.generation).toBe(1);
    expect(fixture.source.cutRef).toBe(at);
    expect(fixture.state).not.toHaveProperty("supervisorEpisodes");
    expect(() => exportReplayFixture(state, { name: "cut", at: "ev-g9-999-nope" })).toThrow(/not in the run's state/);
  });

  it("takes the counters at the cut from an episode's recorded view, and drops what that view lacks", () => {
    const state = source();
    const base = loadReplayFixture(FIXTURE).state;
    const view = { current: { stageId: "fix", attempt: 1 }, generation: 2, budgets: { ...base.budgets, corrections: 0 }, stateRevision: 7 };
    const withEpisode = { ...state, supervisorEpisodes: [{ episodeId: "ep-x", turn: 1, input: { view } }], privateState: '{"later":true}', candidateDigest: "later", lastResume: { generation: 9, at: "later" } } as unknown as DurableRunState;
    const { fixture } = exportReplayFixture(withEpisode, { name: "e", at: base.evidence.at(-1)!.ref, episode: "ep-x" });
    expect(fixture.state.budgets.corrections).toBe(0);
    expect(fixture.state.stateRevision).toBe(7);
    expect(fixture.state).not.toHaveProperty("privateState");
    expect(fixture.state).not.toHaveProperty("candidateDigest");
    expect(fixture.state).not.toHaveProperty("lastResume");
    expect(() => exportReplayFixture(state, { name: "e", episode: "ep-x" })).toThrow(/needs --at/);
  });

  it("neutralizes private text planted in a state and keeps the config pin consistent with its text", () => {
    const state = source();
    state.intake = { ...state.intake, task: { ...state.intake.task, request: "Fix o/r#1 for jo.doe@corp.example.com" }, repoPath: "/home/jdoe/src/secret-repo" };
    (state.evidence[0]!.payload as Record<string, unknown>).note = { body: "private words", token: `ghp_${"Q9".repeat(15)}` };
    const { fixture } = exportReplayFixture(state, { name: "p", sanitize: { replace: [["secret-repo", "repo"]] } });
    const text = JSON.stringify(fixture);
    expect(text).not.toMatch(/jdoe|corp\.example|private words|ghp_|secret-repo/);
    expect(fixture.state.intake.repoPath).toBe("/home/user/src/repo");
    expect(replayView(fixture).task.request).toBe(placeholder("request"));
  });

  it("reads a run directory's state.json with its evidence blobs resolved against that directory", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "replay-run-"));
    cleanup.push(dir);
    writeFileSync(path.join(dir, "state.json"), JSON.stringify(source()));
    const state = readRunState(dir);
    expect(state.stateDir).toBe(dir);
    expect(state.evidence.length).toBeGreaterThan(0);
  });
});

describe("the runner", () => {
  /** A plugin that records the view it was given and stops. */
  const probe = (seen: RunView[]): GraphPlugin =>
    ({
      describe: () => {
        throw new Error("not used");
      },
      advance: (view: RunView): GraphDecision => {
        seen.push(view);
        return { action: { type: "stop", stop: { reason: "probe", blocker: "probe", retryable: false } }, reason: "probe" } as GraphDecision;
      },
      evaluate: () => ({ status: "inconclusive", reason: "not used" }),
    }) as unknown as GraphPlugin;

  it("gives the plugin the view the controller builds from the state, with the pinned config", async () => {
    const seen: RunView[] = [];
    const result = await replayDecision(FIXTURE, { plugin: probe(seen) });
    expect(result.decision.action.type).toBe("stop");
    const view = seen[0]!;
    expect(view.evidence).toHaveLength(loadReplayFixture(FIXTURE).state.evidence.length);
    expect(view.generation).toBe(2);
    expect(view.current).toEqual({ stageId: "fix", attempt: 1 });
    expect(view.config).toMatchObject({ name: "banyandb" });
    expect(view.agentSessions?.map((s) => s.operationId)).toContain("op-150-89b8d796");
    expect(view.agentSessions?.some((s) => s.operationId.startsWith("op-231"))).toBe(false);
  });

  it("names the missing build when a bundle cannot be loaded", async () => {
    await expect(replayDecision(FIXTURE, { bundlePath: path.join(tmpdir(), "no-such-bundle") })).rejects.toThrow(/graphloom\.manifest\.json/);
  });
});
