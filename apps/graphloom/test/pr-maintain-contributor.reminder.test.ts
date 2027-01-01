// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/** pr-maintain's author reminder end to end (docs/design-pr-maintain.md §23): the loop's tick over the real reads, then the run it starts. */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { evaluate } from "@graphloom/loop";
import type { LoopCandidatesInput, LoopCandidatesReply } from "@graphloom/sdk";
import { loadRunState } from "@graphloom/controller";
import type { FakeGitHub } from "@graphloom/executor-github/testing";
import { createLoopReadHost } from "../src/loop-read-host.js";
import { comments, HEAD, pr, profile, run, writes, type Case } from "./pr-maintain-contributor.js";

const ago = (days: number): string => new Date(Date.now() - days * 24 * 60 * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");
const QUESTION = { id: 5, author: "maintainer", body: "Could you add a test for the empty case?", createdAt: ago(8) };
const ANSWER = { items: [{ id: "c5", asks: "yes", reason: "it asks for a test" }] };
const plugin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../examples/plugins/pr-maintain");

async function tick(github: FakeGitHub, maintain: Record<string, unknown>, now = new Date().toISOString()): Promise<{ candidates: { key: string; taskArgs: string[] }[]; notices?: { id: string; text: string }[]; skipped?: { key: string; reason: string }[] }> {
  const { loopCandidates } = (await import(/* @vite-ignore */ path.join(plugin, "dist/index.js"))) as { loopCandidates: (input: LoopCandidatesInput) => LoopCandidatesReply };
  const allowedReads = (JSON.parse(readFileSync(path.join(plugin, "graphloom.manifest.json"), "utf8")) as { loop: { reads: string[] } }).loop.reads;
  const host = await createLoopReadHost({ config: { github: { tokenEnv: "READ_TOKEN", baseUrl: github.baseUrl } }, env: { READ_TOKEN: "read-token" }, loopName: "maintain", tickId: "t1" });
  try {
    const out = await evaluate({ hook: async (input) => loopCandidates(input), read: (read) => host.read(read, new AbortController().signal) }, { protocol: 1, profile: profile(undefined, undefined, undefined, undefined, maintain), now, allowedReads });
    expect(out, JSON.stringify(out)).toHaveProperty("candidates");
    return out as never;
  } finally {
    await host.close();
  }
}

describe("reminder.enabled reminds an author who did not answer (docs/design-pr-maintain.md §23)", () => {
  const base = (reminder: Record<string, unknown> = {}, more: Case = {}): Case => ({
    reminderCheck: true, classifier: ANSWER, maintain: { reminder: { enabled: true, ...reminder } }, pull: { labels: ["bug"], milestone: 2, createdAt: ago(20) },
    commits: [{ sha: HEAD, message: "fix", author: "contributor", committedDate: ago(20) }], setup: (g) => { g.comments.set(7, [QUESTION]); }, ...more,
  });

  it("from the tick to the one comment; a second run and the next tick find it on GitHub, and a dry run writes nothing", async () => {
    const maintain = { reminder: { enabled: true } };
    const dry = await run("prc-remind-dry", base({ dryRun: true }));
    expect(dry.report, `${dry.report.stopReason}: ${dry.report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(dry.report.outcome).toMatchObject({ label: "reminder-dry-run", nothingToDeliver: true });
    expect(dry.report.blocker).toContain("Hi @contributor, thank you for your work on this pull request! [This comment](");
    expect(writes(dry.github)).toEqual([]);

    const { github } = dry;
    const started = (await tick(github, maintain)).candidates.filter((c) => c.key.includes("@waiting"));
    expect(started).toEqual([{ key: "github:acme/widget#7@waiting-c5-c5-remind-live", taskArgs: ["acme/widget#7 (author reminder check)"], exclusive: "author-reminder" }]);

    const { report, agentJobs } = await run("prc-remind", base(), github);
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome).toMatchObject({ label: "reminded", nothingToDeliver: true });
    expect(agentJobs).toHaveLength(1);
    const posted = comments(github).filter((c) => c.id !== 5);
    expect(posted).toHaveLength(1);
    expect(posted[0]!.body).toMatch(/^Hi @contributor, thank you for your work on this pull request! \[This comment\]\(https:\S+#issuecomment-5\) is still waiting for an answer from you\. .*A short reply is enough\.\n\n<!-- graphloom-author-reminder: c5 -->/);
    expect(writes(github).map((r) => `${r.method} ${r.path}`)).toEqual(["POST /repos/acme/widget/issues/7/comments"]);
    expect(pr(github)).toMatchObject({ state: "open", labels: ["bug"] });
    const state = await loadRunState(report.stateDir);
    expect(state.receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(["inspect", "remind"]);

    const again = await run("prc-remind-again", base(), github);
    expect(again.report.outcome, again.report.blocker).toMatchObject({ label: "not-reminded" });
    expect(again.report.blocker).toContain("once for this waiting period");
    expect(again.agentJobs).toEqual([]);
    expect(writes(github)).toHaveLength(1);
    const next = await tick(github, maintain);
    expect(next.candidates.filter((c) => c.key.includes("@waiting"))).toEqual([]);
    expect(next.skipped).toContainEqual({ key: "github:acme/widget#7@waiting-c5", reason: expect.stringContaining("was reminded on") });
    expect(next.notices).toBeUndefined();
    // Two weeks after the question the maintainer is told, and nothing is written.
    const later = await tick(github, maintain, new Date(Date.now() + 8 * 24 * 60 * 60_000).toISOString());
    expect(later.notices).toEqual([{ id: "github:acme/widget#7@waiting-c5-decide", text: expect.stringMatching(/^acme\/widget#7 is yours to decide: its author has not answered for 16 days/) }]);
    expect(writes(github)).toHaveLength(1);
  }, 300_000);

  it("a comment GitHub refuses stops the run for the operator; without the write token nothing is posted either", async () => {
    const refused = await run("prc-remind-refused", base({}, { refuse: [["POST", "/repos/acme/widget/issues/7/comments", 403]] }));
    expect(refused.report).toMatchObject({ status: "stopped", stopReason: "author reminder cannot be settled" });
    const ungranted = await run("prc-remind-ungranted", base({}, { githubWrites: false }));
    expect(ungranted.report.status, ungranted.report.blocker).toBe("stopped");
    for (const out of [refused, ungranted]) expect(comments(out.github)).toHaveLength(1);
  }, 240_000);
});
