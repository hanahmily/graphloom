// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { RehearsalScenario } from "@graphloom/sdk";
import { describe, expect, it } from "vitest";
import { rehearsal, REHEARSAL_HEAD } from "../src/rehearsal.js";
import { CATCHUP_SCHEMA_NAME, deltaOf, planCatchUp, stillAnchored, validItems } from "../src/kit/catchup.js";
import { localFiles, localManifestCommand, localPatchCommand } from "../src/kit/localdiff.js";
import { pullFile } from "../src/kit/snapshot.js";
import { BANYANDB, assignmentOf, simulate, type Simulation } from "./support.js";

// A review pins the commit it started on and finishes it (docs/design-pr-triage-loop.md §6.2): the head is looked at once, at the last
// step before Publish; a move that left the pull request's own diff alone is said so, one that changed it gets one catch-up over the
// delta, and the review is posted on the commit it covers.

const { stageLabels: _on, ...PLAIN } = BANYANDB;
const CONFIG = { ...PLAIN, stageLabels: { consume: true } };
const PINNED = REHEARSAL_HEAD;
const MERGED = "b".repeat(40);
const LATER = "c".repeat(40);
const short = (s: string): string => s.slice(0, 12);

const scenario = (): RehearsalScenario => {
  const s = structuredClone(rehearsal(CONFIG).scenarios["review-layer"]!);
  for (const read of s.reads?.["graphloom.github/get-pull"] ?? []) (read as { item: { labels: string[] } }).item.labels = ["enhancement", "gl:code-review"];
  return s;
};
const own = (s: RehearsalScenario) => (s.reads!["graphloom.github/list-pull-files"]![0] as { items: Array<{ path: string; patch: string }> }).items;
/** The pull request's own file list with the first changed line edited: the author's push. */
const pushed = (s: RehearsalScenario) => {
  const files = structuredClone(own(s));
  files[0]!.patch = files[0]!.patch.replace("+\tif n > max && max > 0 {", "+\tif n >= max && max > 0 {");
  return files;
};
const ADDED_LINE = 31;
const run = (live: NonNullable<Parameters<typeof simulate>[0]>["live"] | undefined, catchup?: unknown, s: RehearsalScenario = scenario()): Simulation => {
  if (catchup !== undefined) s.results[CATCHUP_SCHEMA_NAME] = [{ output: catchup } as never];
  return simulate({ scenario: s, maxSteps: 800, through: "end", config: CONFIG, ...(live !== undefined ? { live } : {}) });
};
const catchups = (sim: Simulation) => sim.jobs.filter((j) => j.resultSchema === CATCHUP_SCHEMA_NAME);
const transitions = (sim: Simulation) => sim.github.transitions.map((t) => t.expectedHead);

describe("a head moved by a base merge: the pinned commit's review is published as it is", () => {
  it("before Publish: one review on the pinned commit, with the line that the pull request's own diff did not change", () => {
    const sim = run({ heads: [MERGED] });
    expect(sim.final).toMatchObject({ action: { type: "stop", stop: { reason: "complete" } } });
    expect(sim.github.creates).toHaveLength(1);
    const post = sim.github.creates[0]!;
    expect(post.commitId).toBe(PINNED);
    expect(post.idempotencyKey).toBe(`review-${short(PINNED)}`);
    const body = String(post.body);
    expect(body).toContain(`Reviewed at \`${short(PINNED)}\`; the head has since moved to \`${short(MERGED)}\` (no change to the pull request's own diff).`);
    // The marker, which the re-review reads the reviewed commit from, names the pinned commit.
    expect(body).toContain(`<!-- graphloom-review: ${PINNED} `);
    expect(catchups(sim)).toEqual([]);
    expect(transitions(sim)).toEqual([MERGED]);
  });

  it("looks at the head only in Publish: the stages before it read no pull request metadata (a move mid-run changes nothing until the last step)", () => {
    const sim = run({ heads: [MERGED] });
    const reads = sim.jobs.filter((j) => j.executor?.id === "graphloom.github/get-pull");
    expect(reads.length).toBeGreaterThan(0);
    // Fetch's one read, then the head check's two (before and after the files); nothing in Report, Review or Draft.
    expect(reads.filter((j) => j.stageId === "fetch")).toHaveLength(1);
    expect(reads.filter((j) => j.stageId === "publish")).toHaveLength(2);
    expect(reads.filter((j) => !["fetch", "publish"].includes(j.stageId))).toEqual([]);
  });

  it("reads no files and says nothing when the head did not move", () => {
    const sim = run(undefined);
    expect(String(sim.github.creates[0]!.body)).not.toContain("has since moved");
    expect(sim.jobs.filter((j) => j.stageId === "publish" && j.executor?.id === "graphloom.github/list-pull-files")).toEqual([]);
    expect(sim.github.creates[0]!.commitId).toBe(PINNED);
  });

  it("before Fetch: the pinned commit's own diff is read from the Git objects, not from the file list of the head GitHub shows now", () => {
    const s = scenario();
    for (const read of s.reads!["graphloom.github/get-pull"]!) (read as { item: { head: { sha: string } } }).item.head.sha = MERGED;
    const files = own(s);
    const base = /base=(\w+)/.exec(s.commands!["head-tree"]!.stdout ?? "")![1]!;
    s.commands!["local-files"] = { exitCode: 0, stdout: JSON.stringify({ base, head: PINNED, files: [{ path: files[0]!.path, previousPath: null, status: "A", additions: 35, deletions: 0, binary: false }] }) };
    s.commands!["local-patch-0"] = { exitCode: 0, stdout: files[0]!.patch };
    const sim = simulate({ scenario: s, maxSteps: 800, through: "end", config: CONFIG });
    expect(sim.final).toMatchObject({ action: { type: "stop", stop: { reason: "complete" } } });
    const local = sim.jobs.filter((j) => (j.input as { commands?: Array<{ id: string }> }).commands?.some((c) => c.id.startsWith("local-")));
    expect(local.map((j) => j.stageId)).toEqual(["fetch", "fetch"]);
    expect(sim.receipts.every((r) => r.valid)).toBe(true);
    expect(sim.github.creates).toHaveLength(1);
    expect(sim.github.creates[0]!.commitId).toBe(PINNED);
    expect(String(sim.github.creates[0]!.body)).toContain(`the head has since moved to \`${short(MERGED)}\` (no change to the pull request's own diff)`);
  });

  it("before Fetch, with the author's push: the review is of the pinned commit's diff, and the one catch-up covers the push", () => {
    const s = scenario();
    for (const read of s.reads!["graphloom.github/get-pull"]!) (read as { item: { head: { sha: string } } }).item.head.sha = MERGED;
    const files = own(s);
    const base = /base=(\w+)/.exec(s.commands!["head-tree"]!.stdout ?? "")![1]!;
    s.commands!["local-files"] = { exitCode: 0, stdout: JSON.stringify({ base, head: PINNED, files: [{ path: files[0]!.path, previousPath: null, status: "A", additions: 35, deletions: 0, binary: false }] }) };
    s.commands!["local-patch-0"] = { exitCode: 0, stdout: files[0]!.patch };
    // What GitHub lists now (at the moved head) is the author's later change.
    (s.reads!["graphloom.github/list-pull-files"]![0] as { items: unknown[] }).items = pushed(s);
    s.results[CATCHUP_SCHEMA_NAME] = [{ output: { items: [{ path: files[0]!.path, line: 31, text: "The comparison now rejects n equal to max." }] } } as never];
    const sim = simulate({ scenario: s, maxSteps: 800, through: "end", config: CONFIG });
    expect(sim.final).toMatchObject({ action: { type: "stop", stop: { reason: "complete" } } });
    expect(catchups(sim)).toHaveLength(1);
    expect(sim.github.creates[0]!.commitId).toBe(MERGED);
  });
});

describe("an author's push before Publish: one delta review, one review on the new head", () => {
  const push = (): Simulation => {
    const s = scenario();
    return run({ heads: [MERGED], files: pushed(s) }, { items: [{ path: "pkg/schema/ttl.go", line: ADDED_LINE, text: "n >= max now rejects the value max itself, which the doc says is allowed." }, { path: "pkg/other.go", line: 3, text: "outside the delta" }, { path: "pkg/schema/ttl.go", line: 90, text: "not an added line" }] }, s);
  };

  it("runs exactly one read-only catch-up over the delta alone, with the reviewer's harness", () => {
    const sim = push();
    const jobs = catchups(sim);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ stageId: "publish", kind: "agent", readOnly: true });
    const text = assignmentOf(jobs[0]!);
    expect(text).toContain("n >= max");
    expect(text).toContain(`the head is now ${MERGED}`);
    expect(text).toContain(`review of commit ${PINNED}`);
  });

  it("publishes one review on the new head, with the new items of the delta only", () => {
    const sim = push();
    expect(sim.final).toMatchObject({ action: { type: "stop", stop: { reason: "complete" } } });
    expect(sim.github.creates).toHaveLength(1);
    const post = sim.github.creates[0]!;
    expect(post.commitId).toBe(MERGED);
    expect(post.idempotencyKey).toBe(`review-${short(MERGED)}`);
    const body = String(post.body);
    expect(body).toContain(`Reviewed at \`${short(PINNED)}\`, caught up to \`${short(MERGED)}\`.`);
    expect(body).toContain("1 new item");
    expect(body).toContain("`pkg/schema/ttl.go:31`: n >= max now rejects the value max itself");
    expect(body).not.toContain("outside the delta");
    expect(body).not.toContain("not an added line");
    expect(body).toContain(`<!-- graphloom-review: ${MERGED} `);
    // The new item is open: the verdict counts it, with the pinned review's finding.
    expect(body.split("\n")[0]).toBe("Changes requested: 2 open");
    // The inline comment of the file the author changed is in the body now: its line is not the pinned commit's.
    expect(post.comments).toEqual([]);
    expect(body).toContain("<!-- graphloom-finding: F3 -->");
    expect(transitions(sim)).toEqual([MERGED]);
    expect(sim.receipts.every((r) => r.valid)).toBe(true);
  });

  it("says no new item when the catch-up found none, and passes a clean pinned review through", () => {
    const s = scenario();
    const sim = run({ heads: [MERGED], files: pushed(s) }, { items: [] }, s);
    expect(String(sim.github.creates[0]!.body)).toContain("reviewed up to `" + short(MERGED) + "`: no new item.");
    expect(sim.github.creates[0]!.commitId).toBe(MERGED);
  });

  it("posts the pinned review, saying the change was not covered, when the catch-up did not complete", () => {
    const s = scenario();
    s.results[CATCHUP_SCHEMA_NAME] = [{ output: { items: [] } } as never];
    const sim = simulate({ scenario: s, maxSteps: 800, through: "end", config: CONFIG, live: { heads: [MERGED], files: pushed(s) }, tamper: (job, [record]) => (job.resultSchema === CATCHUP_SCHEMA_NAME ? [{ ...record!, payload: { producer: (record!.payload as { producer: unknown }).producer, codingAgent: { status: "failed" } } }] : undefined) });
    expect(sim.github.creates[0]!.commitId).toBe(PINNED);
    expect(String(sim.github.creates[0]!.body)).toContain("that this review did not cover (its catch-up did not complete)");
    expect(transitions(sim)).toEqual([PINNED]);
  });
});

describe("a changed file whose patch GitHub did not give", () => {
  it("fails closed: no catch-up, the pinned review, and the trigger label stays bound to the pinned head", () => {
    const s = scenario();
    const files = pushed(s);
    (files[0] as { patch: string | null }).patch = null;
    const sim = run({ heads: [MERGED, MERGED], files }, { items: [] }, s);
    expect(catchups(sim)).toEqual([]);
    expect(sim.github.creates[0]!.commitId).toBe(PINNED);
    expect(String(sim.github.creates[0]!.body)).toContain("was not given, so the change cannot be reviewed");
    expect(transitions(sim)).toEqual([PINNED]);
  });
});

describe("a second push during the catch-up: no second catch-up", () => {
  it("publishes on the head the catch-up reached and says where the head stands", () => {
    const s = scenario();
    // Reads of the head in order: the first, the one that confirms it after the files, and the one after the catch-up.
    const sim = run({ heads: [MERGED, MERGED, LATER], files: pushed(s) }, { items: [] }, s);
    expect(catchups(sim)).toHaveLength(1);
    expect(sim.github.creates).toHaveLength(1);
    const post = sim.github.creates[0]!;
    expect(post.commitId).toBe(MERGED);
    expect(String(post.body)).toContain(`caught up to \`${short(MERGED)}\`; the head has since moved again to \`${short(LATER)}\` (the next round's: there is one catch-up per run).`);
    // The trigger label is not consumed for a head that was not reviewed: the write stays bound to the pinned head and finds it stale.
    expect(transitions(sim)).toEqual([PINNED]);
    expect(sim.final).toMatchObject({ action: { type: "stop", stop: { reason: "complete" } } });
  });

  it("fails closed when the head kept moving while its files were read: the pinned review, the move said", () => {
    const sim = run({ heads: [MERGED, LATER], files: pushed(scenario()) });
    expect(catchups(sim)).toEqual([]);
    expect(sim.github.creates[0]!.commitId).toBe(PINNED);
    expect(String(sim.github.creates[0]!.body)).toContain(`the head has since moved to \`${short(LATER)}\` (the head kept moving while its files were read)`);
  });

  it("fails closed when a read fails", () => {
    for (const fail of ["pull", "files"] as const) {
      const sim = run({ heads: [MERGED], fail });
      expect(catchups(sim)).toEqual([]);
      expect(sim.github.creates[0]!.commitId).toBe(PINNED);
      expect(transitions(sim)).toEqual([PINNED]);
    }
  });
});

describe("the posting grant is not spent on a catch-up", () => {
  it("stops with the draft before any catch-up job when the runner grants no write", () => {
    const s = scenario();
    const sim = simulate({ scenario: s, maxSteps: 800, through: "end", config: CONFIG, live: { heads: [MERGED], files: pushed(s) }, executors: [{ id: "graphloom.github/create-pull-review", effectGranted: false } as never] });
    expect(catchups(sim)).toEqual([]);
    expect(sim.final).toMatchObject({ action: { type: "stop", stop: { reason: "posting not enabled" } } });
  });
});

describe("the delta, the anchors and the local diff", () => {
  const f = (path: string, patch: string) => pullFile({ path, status: "modified", previousPath: null, additions: 1, deletions: 0, patch, patchOmitted: false })!;
  const A = f("a.go", "@@ -1,2 +1,3 @@\n x\n+one\n y");
  const B = f("b.go", "@@ -1,2 +1,3 @@\n x\n+two\n y");

  it("is the files whose own diff is new or different, not the ones a base merge only shifted", () => {
    const shifted = f("b.go", "@@ -40,2 +44,3 @@\n elsewhere\n+two\n else");
    const edited = f("a.go", "@@ -1,2 +1,3 @@\n x\n+one!\n y");
    const added = f("c.go", "@@ -0,0 +1 @@\n+three");
    const d = deltaOf([A, B], [edited, shifted, added], MERGED);
    expect(d.files.map((x) => x.path)).toEqual(["a.go", "c.go"]);
    expect(deltaOf([A, B], [A], MERGED).dropped).toEqual(["b.go"]);
  });

  it("keeps an item only on a line the delta added, and at most the bound", () => {
    const d = deltaOf([], [A, B], MERGED);
    const out = validItems({ items: [{ path: "a.go", line: 2, text: "ok" }, { path: "a.go", line: 2, text: "again" }, { path: "a.go", line: 1, text: "context" }, { path: "z.go", line: 1, text: "no file" }, { path: "b.go", line: 2, text: " " }, { items: 1 }] }, d);
    expect(out.items).toEqual([{ path: "a.go", line: 2, text: "ok" }]);
    expect(out.dropped).toBe(5);
  });

  it("moves an inline comment to the body when its line or text is not the same at the new head", () => {
    const moved = f("b.go", "@@ -9,2 +9,3 @@\n x\n+two\n y");
    expect(stillAnchored({ path: "b.go", line: 2, side: "RIGHT" }, [B], [B], [])).toBe(true);
    expect(stillAnchored({ path: "b.go", line: 2, side: "RIGHT" }, [B], [moved], [])).toBe(false);
    expect(stillAnchored({ path: "b.go", line: 2, side: "RIGHT" }, [B], [B], ["b.go"])).toBe(false);
  });

  it("bounds what the catch-up reviewer is given and names what it leaves out", () => {
    const big = f("big.go", `@@ -1,1 +1,3000 @@\n x\n${"+line of the author's change\n".repeat(3000)}`);
    const text = planCatchUp({ pr: { owner: "o", repo: "r", number: 1, head: PINNED }, delta: { head: MERGED, files: [big, A, B, f("d.go", "@@ -1 +1 @@\n+d")], dropped: ["gone.go"] }, focus: "correctness" });
    expect(text.length).toBeLessThan(60_000);
    expect(text).toContain("the patch is cut here");
    expect(text).toContain("gone.go");
  });

  it("reads the local diff: a manifest, then a patch per file, as GitHub gives them", () => {
    const base = "a".repeat(40);
    const m = localManifestCommand(base, PINNED);
    const manifest = JSON.stringify({ base, head: PINNED, files: [{ path: "a.go", previousPath: null, status: "M", additions: 1, deletions: 0, binary: false }, { path: "new.go", previousPath: "old.go", status: "R", additions: 0, deletions: 0, binary: false }, { path: "img.png", previousPath: null, status: "A", additions: 0, deletions: 0, binary: true }] });
    const cmd = (command: { id: string; argv: string[] }, stdout: string, exitCode = 0) => ({ ref: `e-${command.id}`, kind: "command", payload: { command: { ...command, exitCode, stdoutTail: stdout, stderrTail: "" } } }) as never;
    const first = localFiles([], base, PINNED, 100);
    expect(first).toMatchObject({ state: "run" });
    const ev = [cmd(m, manifest)];
    const second = localFiles(ev, base, PINNED, 100);
    expect(second.state === "run" ? second.commands.map((c) => c.id) : []).toEqual(["local-patch-0", "local-patch-1"]);
    const patches = [cmd(localPatchCommand(0, base, PINNED, { path: "a.go", previousPath: null }), "@@ -1,2 +1,3 @@\n x\n+one\n y\n"), cmd(localPatchCommand(1, base, PINNED, { path: "new.go", previousPath: "old.go" }), "")];
    const done = localFiles([...ev, ...patches], base, PINNED, 100);
    expect(done.state).toBe("ready");
    if (done.state === "ready") {
      expect(done.files.map((x) => [x.path, x.status, x.previousPath, x.patch === null])).toEqual([["a.go", "modified", null, false], ["new.go", "renamed", "old.go", true], ["img.png", "added", null, true]]);
      expect(done.files[0]!.parsed.added).toBe(1);
    }
    // A manifest for another base or head is not this one's.
    expect(localFiles(ev, "b".repeat(40), PINNED, 100).state).toBe("run");
  });
});
