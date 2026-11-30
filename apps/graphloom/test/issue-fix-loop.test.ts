// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe as vitestDescribe, expect, it } from "vitest";
import { confinementUnsupported } from "@graphloom/runner";
import { startFakeGitHub, type FakeGitHub, type FakeIssue } from "@graphloom/executor-github/testing";
import { LOOP_EXIT, loopEvaluate } from "../src/loop-cli.js";

// The hook runs only confined, so these tests need bubblewrap; without it they are skipped (loop-confine.test.ts checks the refusal).
const bwrapUnsupported = await confinementUnsupported();
const describe = (name: string, fn: () => void) => vitestDescribe.skipIf(bwrapUnsupported !== undefined)(bwrapUnsupported !== undefined ? `${name} (skipped: ${bwrapUnsupported})` : name, fn);

const issueFix = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "examples", "plugins", "issue-fix");
const TOKEN = "ghp_issue_fix_loop_test_token";
const NOW = "2026-11-30T10:00:00.000Z";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { while (cleanups.length > 0) await cleanups.pop()!().catch(() => undefined); });

/** The shipped graphloom profile with a loop section: the real hook, the real evaluator, the plugin host and the read host, a fake GitHub. */
async function world(issues: FakeIssue[], loop: unknown) {
  const out = await mkdtemp(path.join(os.tmpdir(), "graphloom-issue-fix-loop-"));
  cleanups.push(() => rm(out, { recursive: true, force: true }));
  const server: FakeGitHub = await startFakeGitHub({ issues });
  cleanups.push(() => server.close());
  await mkdir(path.join(out, "plugins"));
  await symlink(issueFix, path.join(out, "plugins", "issue-fix"));
  const profile = JSON.parse(await readFile(path.join(issueFix, "profiles", "graphloom.json"), "utf8")) as Record<string, unknown>;
  const profileFile = path.join(out, "profile.json");
  await writeFile(profileFile, JSON.stringify({ ...profile, ...(loop === undefined ? {} : { loop }) }));
  const runnerConfig = path.join(out, "runner.json");
  await writeFile(runnerConfig, JSON.stringify({ harness: "claude-code", allowUnrestricted: true, github: { tokenEnv: "ISSUE_FIX_LOOP_TOKEN", baseUrl: server.baseUrl } }));
  const owner = (profile.issues as { owner: string; repo: string });
  const evaluate = async () => {
    const lines: string[] = [], errors: string[] = [];
    const code = await loopEvaluate({ out, graph: "issue-fix", profile: profileFile, runnerConfig, now: NOW, json: true, env: { PATH: process.env.PATH, ISSUE_FIX_LOOP_TOKEN: TOKEN } }, (l) => void lines.push(l), (l) => void errors.push(l));
    return { code, text: lines.join("\n"), errText: errors.join("\n") };
  };
  return { server, evaluate, ref: `${owner.owner}/${owner.repo}` };
}

const issue = (number: number, over: Partial<FakeIssue> = {}): FakeIssue => ({ number, title: `issue ${number}`, state: "open", labels: [], assignee: "hanahmily", ...over });
type Doc = { outcome: { kind: string; candidates?: Array<{ key: string; taskArgs: string[] }>; reason?: string }; transcript: { rounds: Array<{ reads: Array<{ id: string; input: Record<string, unknown> }> }> } };

describe("issue-fix's loopCandidates through graphloom loop evaluate", () => {
  it("lists the assignee's open issues, never a pull request or another's issue, as keyed candidates with the issue reference", async () => {
    const w = await world(
      [issue(7), issue(3), issue(9, { assignee: "other" }), issue(4, { pullRequest: true }), issue(5, { labels: ["wontfix"] }), issue(6, { state: "closed" }), { number: 8, title: "unassigned", state: "open", labels: [] }],
      { assignee: "hanahmily", labels: { none: ["wontfix"] } },
    );
    const r = await w.evaluate();
    expect(r.code, r.text + r.errText).toBe(LOOP_EXIT.ok);
    const doc = JSON.parse(r.text) as Doc;
    expect(doc.outcome.kind).toBe("candidates");
    // The fake gives every issue one creation time, so the order is by number.
    expect(doc.outcome.candidates).toEqual([3, 7].map((n) => ({ key: `github:${w.ref}#${n}`, taskArgs: [`${w.ref}#${n}`] })));
    expect(doc.transcript.rounds[0]!.reads[0]!.input).toMatchObject({ state: "open", assignee: "hanahmily", perPage: 100, maxPages: 1 });
    const listing = w.server.requests.filter((q) => q.path.includes("/issues?"));
    expect(listing).toHaveLength(1);
    expect(listing[0]!.path).toContain("assignee=hanahmily");
    expect(new Set(w.server.requests.map((q) => q.authorization))).toEqual(new Set([`Bearer ${TOKEN}`]));
  });

  it("pages through more than 100 matching issues in a second, wide round", async () => {
    const w = await world(Array.from({ length: 230 }, (_, i) => issue(i + 1)), { assignee: "hanahmily" });
    const r = await w.evaluate();
    expect(r.code, r.errText).toBe(LOOP_EXIT.ok);
    const doc = JSON.parse(r.text) as Doc;
    expect(doc.outcome.candidates).toHaveLength(230);
    expect(doc.transcript.rounds.map((x) => x.reads.length)).toEqual([1, 4, 0]);
  });

  it("refuses a profile with no loop.assignee (exit 2), naming the profile", async () => {
    const w = await world([issue(1)], undefined);
    const r = await w.evaluate();
    expect(r.code).toBe(LOOP_EXIT.refused);
    expect((JSON.parse(r.text) as Doc).outcome).toMatchObject({ kind: "refused", reason: expect.stringMatching(/^profile .+ has no loop\.assignee$/) });
    expect(w.server.requests).toHaveLength(0);
  });

  it("a rate limited listing defers the tick", async () => {
    const w = await world([issue(1)], { assignee: "hanahmily" });
    w.server.rateLimitNext(100, 120);
    expect((await w.evaluate()).code).toBe(LOOP_EXIT.deferred);
  });
});
