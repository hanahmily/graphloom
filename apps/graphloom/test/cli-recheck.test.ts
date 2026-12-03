// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { afterEach, describe, expect, it } from "vitest";
import { loadRunState } from "@graphloom/controller";
import { makeCliEnv } from "./cli-env.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const writer = [{ bash: "printf 'Hello, GraphLoom!\\n' > GREETING.txt" }, { structured: { summary: "Wrote GREETING.txt." } }];
const reviewer = [{ bash: "cat GREETING.txt" }, { structured: { verdict: "approved", summary: "Reviewed: approved." } }];

describe("graphloom resume --recheck <requirement>", () => {
  it("reaches the controller, which refuses a run it cannot recheck and changes nothing; bad flags are refused first", async () => {
    const env = await makeCliEnv(cleanups);
    await env.fakeClaude({ byPrompt: [{ match: "independent read-only reviewer", steps: reviewer }, { match: "GREETING.txt", steps: writer }] });
    const run = await env.graphloom("run", "task.yaml");
    const report = JSON.parse(run.stdout) as { runId: string; status: string; stateDir: string };
    expect(report.status).toBe("succeeded");
    const before = await loadRunState(report.stateDir);

    const refused = await env.graphloom("resume", report.runId, "--state-root", env.stateRoot, "--recheck", "independent-review");
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(`run ${report.runId} is succeeded: there is nothing to recheck`);
    expect((await loadRunState(report.stateDir)).stateRevision).toBe(before.stateRevision);

    const missing = await env.graphloom("resume", report.runId, "--state-root", env.stateRoot, "--recheck");
    expect(missing.stderr).toContain("--recheck needs a requirement id");
    const rehearsal = await env.graphloom("resume", report.runId, "--state-root", env.stateRoot, "--rehearsal", "--recheck", "independent-review");
    expect(rehearsal.stderr).toContain("--recheck runs a real run's check again; a rehearsal replays its scenario");

    const help = await env.graphloom("--help");
    expect(help.stdout).toContain("[--recheck <requirement>]");
    expect(help.stdout).toContain("resume --recheck <requirement> runs the requirement's check again");
  }, 60_000);
});
