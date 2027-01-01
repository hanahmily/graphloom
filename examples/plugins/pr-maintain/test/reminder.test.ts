// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/** `reminder` (docs/design-pr-maintain.md §23): one comment for an author who left a review or a question without an answer. */
import type { EvidenceRecord, LoopCandidatesInput, LoopCandidatesReply, ValidationInput } from "@graphloom/sdk";
import { validateLoopReply } from "@graphloom/sdk";
import { describe, expect, it } from "vitest";
import {
  definitionFor, loopCandidates, parseMaintainProfile, parsePullText, parseVerdicts, prepareTask, REMINDER_CONTRACT, REMINDER_TEXT, remindedValidator, reminderAssignment, reminding, type Reminding,
} from "../src/index.js";
import type { PullSnapshot } from "../src/evidence.js";
import { profileSet } from "./fixture.js";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const BASE = "c".repeat(40);
const NOW = "2027-01-20T12:00:00Z";
const DAY = 24 * 60 * 60_000;
/** `days` before NOW, to the second. */
const ago = (days: number, seconds = 0): string => new Date(Date.parse(NOW) - days * DAY - seconds * 1000).toISOString().replace(".000Z", "Z");

const config = (reminder: Record<string, unknown> = {}, more: Record<string, unknown> = {}) => profileSet({ holds: "label", loop: { author: "maintainer" }, reminder: { enabled: true, ...reminder }, ...more });

// ---------------------------------------------------------------------------
// One pull request as GitHub has it, which the hook's listing and the run's reads both show

interface World {
  number: number;
  author: string | null;
  /** GitHub's account type of the author. */
  bot?: boolean;
  draft: boolean;
  state: string;
  labels: string[];
  createdAt: string;
  mergeable: boolean | null;
  ci: "success" | "failure";
  queued?: boolean;
  reviews: Record<string, unknown>[];
  comments: Record<string, unknown>[];
  threads: Record<string, unknown>[];
  commits: Record<string, unknown>[];
}
const world = (over: Partial<World> = {}): World => ({
  number: 7, author: "contributor", draft: false, state: "open", labels: ["bug"], createdAt: ago(90), mergeable: true, ci: "success", reviews: [], comments: [], threads: [], commits: [commit(HEAD, ago(80))], ...over,
});
const LINK = "https://github.com/acme/widget/pull/7";
const marker = (head = HEAD, graph = "") => `<!-- graphloom-${graph}review: ${head} op-1-abc -->`;
const review = (id: number, at: string, over: Record<string, unknown> = {}) => ({ id, user: "maintainer", state: "COMMENTED", body: `Changes requested: 1 open\n${marker()}\nRound 2.\n\nWhy?\n\n<!-- graphloom-finding: F1 -->`, commitId: HEAD, submittedAt: at, url: `${LINK}#pullrequestreview-${id}`, ...over });
const clean = (id: number, at: string, first = "Review passed", graph = "") => review(id, at, { body: `${first}\n${marker(HEAD, graph)}\nRound 2.` });
const comment = (id: number, at: string, body: string, author = "maintainer") => ({ id, author, body, createdAt: at, url: `${LINK}#issuecomment-${id}` });
const thread = (id: number, at: string, body: string, user = "maintainer", reviewId = id + 1000) => ({ id, reviewId, inReplyTo: 1, path: "a.go", line: 3, body, user, createdAt: at, url: `${LINK}#discussion_r${id}` });
function commit(sha: string, at: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return { sha, parents: [BASE], message: "fix", author: "contributor", committer: "contributor", authoredDate: at, committedDate: at, ...over };
}
const MERGE = "d".repeat(40);
const baseMerge = (at: string) => commit(MERGE, at, { parents: [HEAD, BASE], author: "maintainer", committer: "web-flow" });

/** What `list-pull-activity` makes of it (executors/github has its own test). */
function events(w: World): Record<string, unknown> {
  const markers = (body: unknown): string[] => [...String(body).matchAll(/<!-- (graphloom-[^\r\n]*?) -->/g)].map((m) => m[1]!);
  return {
    number: w.number, headSha: w.commits.at(-1)!.sha, author: w.author, ...(w.bot === true ? { authorIsBot: true } : {}),
    events: {
      reviews: w.reviews.filter((r) => r.state !== "COMMENTED" || r.body !== "").map((r) => ({ id: r.id, by: r.user, at: r.submittedAt, state: r.state, commit: r.commitId, firstLine: String(r.body).split("\n")[0], markers: markers(r.body) })),
      comments: w.comments.map((c) => ({ id: c.id, by: c.author, at: c.createdAt, markers: markers(c.body) })),
      threads: w.threads.map((c) => ({ id: c.id, by: c.user, at: c.createdAt, reviewId: c.reviewId, markers: markers(c.body) })),
      commits: w.commits.map(({ sha, author, committer, authoredDate, committedDate }) => ({ sha, author, committer, authoredDate, committedDate })),
    },
  };
}
const listed = (w: World): Record<string, unknown> => ({
  number: w.number, author: w.author, draft: w.draft, labels: w.labels, createdAt: w.createdAt, headRef: "fix", headSha: w.commits.at(-1)!.sha, headRepository: "fork/widget", crossRepository: true, baseRef: "main", baseSha: BASE,
  mergeable: w.mergeable === true ? "mergeable" : w.mergeable === false ? "conflicting" : "unknown", mergeState: "blocked", ciState: w.ci, milestone: { number: 1, title: "0.9.0" }, files: ["a.go"], fileTotal: 1, fileRenames: 0, reviews: [],
  ...(w.queued === true ? { mergeQueueEnabled: true, queueEntry: { position: 1, state: "QUEUED", enqueuer: "maintainer" } } : {}),
});

// ---------------------------------------------------------------------------
// The loop

type Reply = { notices?: { id: string; text: string }[]; candidates: { key: string; taskArgs: string[]; exclusive?: string }[]; skipped?: { key: string; reason: string }[]; reads?: { id: string; executor: string; input: Record<string, unknown> }[] };
const ok = (items: unknown[]) => ({ ok: true, output: { github: { items, page: { complete: true } } } });
const hook = (round: number, results: unknown[], profile: unknown, now: string, notices = true): Reply => loopCandidates({ protocol: 1, profile, now, round, results, ...(notices ? { notices } : {}) } as LoopCandidatesInput) as LoopCandidatesReply as Reply;
/** One tick over `worlds`: the reads it asked for, and what it says of the reminders. */
function tick(worlds: World[], profile: unknown = config(), now = NOW, notices = true): { reads: Reply["reads"][]; starts: Reply["candidates"]; waits: { key: string; reason: string }[]; reply: Reply } {
  const reads: Reply["reads"][] = [];
  let results: unknown[] = [];
  for (let round = 0; ; round++) {
    const reply = hook(round, results, profile, now, notices);
    if (reply.reads === undefined) {
      return { reads, reply, starts: reply.candidates.filter((c) => c.key.includes("@waiting")), waits: (reply.skipped ?? []).filter((s) => s.key.includes("@waiting") || s.key.includes("@author-reminders")) };
    }
    reads.push(reply.reads);
    results = reply.reads.map((r) => ({ id: r.id, ...ok(r.id === "reminder-activity" ? worlds.filter((w) => (r.input.numbers as number[]).includes(w.number)).map(events) : r.id.startsWith("pulls") ? worlds.filter((w) => w.state === "open").map(listed) : []) }));
  }
}

// ---------------------------------------------------------------------------
// The run

const snapshot = (w: World): PullSnapshot => ({
  number: w.number, title: "fix: x", body: "", state: "open", merged: false, draft: false, url: LINK, headRef: "fix", headSha: HEAD, headRepository: "fork/widget", baseRef: "main", baseRepository: "acme/widget",
  author: w.author, labels: w.labels, milestone: null, maintainerCanModify: true, mergeable: w.mergeable, mergeableState: "blocked", closes: [],
});
interface RunOptions {
  profile?: unknown;
  now?: string;
  /** The judge's answer for each message it is asked about: yes, no or unsure. */
  judge?: (id: string) => unknown;
  /** Called before each job with its executor; may change the world, or fail the job with a reason. */
  before?: (executor: string, count: number) => string | undefined | void;
  evidence?: EvidenceRecord[];
  stale?: (r: EvidenceRecord) => boolean;
}
let seq = 0;
/** Drives the node over `w` until it ends, as the controller does; a comment it posts is then on the pull request. */
function run(w: World, o: RunOptions = {}): { end: Extract<Reminding, { kind: "done" | "failed" }>; evidence: EvidenceRecord[]; jobs: string[]; posted: string[]; judged: string[] } {
  const profile = parseMaintainProfile(o.profile ?? config());
  const evidence = o.evidence ?? [];
  const jobs: string[] = [];
  const posted: string[] = [];
  const judged: string[] = [];
  const p = snapshot(w);
  for (let i = 0; i < 60; i++) {
    const s = reminding(evidence, p, profile, o.stale);
    if (s.kind === "done" || s.kind === "failed") return { end: s, evidence, jobs, posted, judged };
    const executorId = s.kind === "judge" ? "graphloom.coding-agent/run" : s.job.executorId;
    const name = executorId.split("/")[1]!;
    jobs.push(name);
    const operationId = `op-${++seq}`;
    const producer = { operationId, stageId: "remind", purpose: "diagnostic", readOnly: true, kind: "command", executorId };
    const failure = o.before?.(name, jobs.filter((j) => j === name).length);
    if (typeof failure === "string") {
      evidence.push({ ref: `ev-${seq}`, kind: "other", payload: { producer, executorFailure: { operationId, stageId: "remind", attempt: 1, status: "failed", summary: failure } } });
      continue;
    }
    if (s.kind === "judge") {
      judged.push(s.request.assignment);
      const ids = [.../^For each message \(([^)]*)\)/m.exec(s.request.assignment)![1]!.split(", ")];
      evidence.push({ ref: `ev-${seq}`, kind: "other", resultSchema: REMINDER_CONTRACT, payload: { codingAgent: { status: "completed", output: { items: ids.map((id) => ({ id, asks: o.judge?.(id) ?? "unsure", reason: "because" })) } }, producer } } as EvidenceRecord);
      continue;
    }
    const input = s.job.input;
    const head = w.commits.at(-1)!.sha;
    const items = (v: unknown[]) => ({ items: structuredClone(v), page: { complete: true } });
    const github: Record<string, unknown> =
      name === "get-pull" ? { item: { number: w.number, state: w.state, draft: w.draft, author: w.author, ...(w.bot === true ? { authorIsBot: true } : {}), labels: w.labels, mergeable: w.mergeable, head: { sha: head } } }
      : name === "list-pull-reviews" ? items(w.reviews) : name === "list-issue-comments" ? items(w.comments) : name === "list-pull-review-comments" ? items(w.threads) : name === "list-pull-commits" ? items(w.commits)
      : name === "list-check-suites" ? items([{ status: "completed", conclusion: w.ci }]) : name === "list-commit-statuses" ? { state: "success", totalCount: 0, items: [], complete: true }
      : { outcome: "created" };
    if (name === "create-issue-comment") {
      posted.push(String(input.body));
      w.comments.push(comment(9000 + seq, o.now ?? NOW, String(input.body)));
    }
    evidence.push({ ref: `ev-${seq}`, kind: "other", payload: { github: { query: input, retrievedAt: o.now ?? NOW, ...github }, producer } });
  }
  throw new Error("the node did not end");
}
/** No comment, for `reason`; and the validator says the same from the evidence. */
const quiet = (w: World, reason: RegExp, o: RunOptions = {}) => {
  const r = run(w, o);
  expect(r.end).toMatchObject({ kind: "done", outcome: "not-reminded", reason: expect.stringMatching(reason) });
  expect(r.posted).toEqual([]);
  return r;
};
const reminded = (w: World, o: RunOptions = {}) => {
  const r = run(w, o);
  expect(r.end, JSON.stringify(r.end)).toMatchObject({ kind: "done", outcome: "reminded" });
  expect(r.posted).toHaveLength(1);
  return r;
};

const waiting = (days = 8, over: Partial<World> = {}) => world({ reviews: [review(90, ago(days))], ...over });

describe("the profile", () => {
  it("is off unless asked for, with the ages 7, 14 and 30 days and the default text", () => {
    expect(parseMaintainProfile(profileSet({ holds: "label", loop: { author: "maintainer" } })).maintain.reminder).toBeUndefined();
    expect(parseMaintainProfile(config({ enabled: undefined })).maintain.reminder?.enabled).toBe(false);
    expect(parseMaintainProfile(config()).maintain.reminder).toEqual({ enabled: true, dryRun: false, remindDays: 7, reportDays: 14, readyToCloseDays: 30, holdLabels: [], text: REMINDER_TEXT, judge: {} });
  });
  it("refuses what it cannot use, naming the field", () => {
    for (const [bad, message] of [
      [{ remindDays: 0 }, /reminder\.remindDays must be 1 to 365/], [{ remindDays: 1.5 }, /reminder\.remindDays/], [{ remindDays: 14 }, /needs remindDays \(14\) below reportDays \(14\)/], [{ reportDays: 30 }, /below readyToCloseDays/],
      [{ holdLabels: "x" }, /reminder\.holdLabels/], [{ text: "hi" }, /must hold \{link\}/], [{ text: "{link} {name}" }, /holds \{name\}/], [{ text: "{link} <!-- x -->" }, /HTML comment/], [{ judge: { harness: "x" } }, /reminder\.judge\.harness/], [{ close: true }, /reminder\.close is not a field/], [{ dryRun: 1 }, /dryRun must be true or false/],
    ] as const) expect(() => parseMaintainProfile(config(bad as Record<string, unknown>)), JSON.stringify(bad)).toThrow(message);
    expect(() => parseMaintainProfile(profileSet({ loop: { author: "m" }, reminder: { enabled: true } }))).toThrow(/needs holds "label"/);
  });
  it("adds the node, its edge, contract and agent role only when it is on", () => {
    const off = definitionFor(parseMaintainProfile(profileSet({ holds: "label", loop: { author: "maintainer" } })));
    expect(definitionFor(parseMaintainProfile(config({ enabled: false })))).toEqual(off);
    const on = definitionFor(parseMaintainProfile(config()));
    expect(on.stages.filter((s) => !off.stages.some((x) => x.id === s.id)).map((s) => s.id)).toEqual(["remind"]);
    expect(on.edges!.filter((e) => e.to === "remind" || e.from === "remind")).toEqual([{ from: "inspect", to: "remind" }]);
    expect(on.agentRoles?.at(-1)).toMatchObject({ role: "reminder judge", access: "read", setting: "harnesses.reviewer" });
  });
  it("has a request of its own, without a head, which task new does not take", () => {
    expect(parsePullText("acme/widget#7 (author reminder check)")).toEqual({ owner: "acme", repo: "widget", number: 7, reminder: true });
    expect(parsePullText(`acme/widget#7 at ${HEAD} (author reminder check)`)).toBeUndefined();
    expect(prepareTask({ protocol: 1, args: ["acme/widget#7 (author reminder check)"], profile: config(), repo: { remotes: [] } } as never)).toHaveProperty("refused");
  });
});

describe("the ages", () => {
  it.each([["a second less than 7 days", 7, -1, false], ["7 days", 7, 0, true], ["13 days", 13, 0, true]])("%s since the review", (_, days, seconds, due) => {
    const w = waiting(0, { reviews: [review(90, ago(days as number, seconds as number))] });
    const t = tick([w]);
    expect(t.starts.map((c) => c.key)).toEqual(due ? ["github:acme/widget#7@waiting-r90-r90-remind-live"] : []);
    if (due) { expect(t.starts[0]).toMatchObject({ taskArgs: ["acme/widget#7 (author reminder check)"], exclusive: "author-reminder" }); reminded(w); }
    else {
      expect(t.waits).toEqual([{ key: "github:acme/widget#7@waiting-r90", reason: expect.stringMatching(/has no answer yet; a reminder is due from 2027-01-20T12:00:01Z/) }]);
      quiet(w, /waited less than 7 days; a reminder is due from/);
    }
  });
  it("after the reminder the loop only says whose the wait is, and no run starts", () => {
    const at = (days: number, remindedDays: number) => tick([waiting(days, { comments: [comment(5, ago(remindedDays), "Hi\n\n<!-- graphloom-author-reminder: r90 -->")] })]);
    for (const [days, by, reason] of [[10, 3, /^its author has not answered/], [14, 7, /^the maintainer's to decide, finish the change or announce/], [30, 23, /^ready to close, the maintainer's to decide/]] as const) {
      const t = at(days, by);
      expect(t.starts).toEqual([]);
      expect(t.waits).toEqual([{ key: "github:acme/widget#7@waiting-r90", reason: expect.stringMatching(reason) }]);
    }
    expect(at(13.99, 6.99).waits[0]!.reason).toMatch(/^its author has not/);
  });
  it("at 14 and at 30 days the maintainer gets a notice, one per step and waiting period, with nobody's words; not without a posted reminder, nor from a GraphLoom that does not take notices", () => {
    const at = (days: number, by: number, ...rest: unknown[]) => tick([waiting(days, { comments: [comment(5, ago(by), "Hi\n\n<!-- graphloom-author-reminder: r90 -->")] })], ...(rest as [])).reply.notices;
    expect(at(13.99, 6.99)).toBeUndefined();
    expect(at(14, 7)).toEqual([{ id: "github:acme/widget#7@waiting-r90-decide", text: `acme/widget#7 is yours to decide: its author has not answered for 14 days (since ${ago(14)}, reminded on ${ago(7)}). Finish the change on the same pull request, or announce that it will be closed: ${LINK}` }]);
    expect(at(29.99, 22)!.map((n) => n.id)).toEqual(["github:acme/widget#7@waiting-r90-decide"]);
    expect(at(30, 23)).toEqual([{ id: "github:acme/widget#7@waiting-r90-close", text: `acme/widget#7 is ready to close: its author has not answered for 30 days (since ${ago(30)}, reminded on ${ago(23)}). Close it, or finish the change on the same pull request: ${LINK}` }]);
    expect(at(14, 7, config(), NOW, false)).toBeUndefined();
    for (const profile of [config(), config({ dryRun: true })]) expect(tick([waiting(40)], profile).reply.notices).toBeUndefined();
    const answered = waiting(40, { comments: [comment(5, ago(20), "Hi\n\n<!-- graphloom-author-reminder: r90 -->"), comment(6, ago(1), "sorry, back now", "contributor")] });
    expect(tick([answered]).reply.notices).toBeUndefined();
  });
  it("at most 20 notices a tick, and each is one the protocol takes", () => {
    const reply = tick(Array.from({ length: 20 }, (_, i) => waiting(40, { number: i + 1, comments: [comment(5, ago(20), "Hi\n\n<!-- graphloom-author-reminder: r90 -->")] }))).reply;
    expect(reply.notices).toHaveLength(20);
    // The longest names GitHub allows, too.
    for (const n of reply.notices!) expect(n.text.replaceAll("acme/widget", `${"o".repeat(39)}/${"r".repeat(100)}`).length).toBeLessThan(600);
    expect(() => validateLoopReply(reply, { maxReadsPerRound: 8, maxCandidates: 500 })).not.toThrow();
  });
  it("the ages are the profile's", () => {
    const profile = config({ remindDays: 2, reportDays: 3, readyToCloseDays: 4 });
    expect(tick([waiting(2)], profile).starts).toHaveLength(1);
    reminded(waiting(2), { profile });
  });
  it("first run with old pull requests: a reminder first, one per tick and the oldest first; a report no sooner than 7 days after it", () => {
    const worlds = [waiting(20, { number: 1 }), waiting(60, { number: 2 }), waiting(35, { number: 3 })];
    const t = tick(worlds);
    expect(t.starts.map((c) => /#(\d)/.exec(c.key)![1])).toEqual(["2", "3", "1"]);
    expect(new Set(t.starts.map((c) => c.exclusive))).toEqual(new Set(["author-reminder"]));
    expect(t.waits).toEqual([]);
    const w = worlds[1]!;
    reminded(w);
    const later = (days: number) => tick([w], config(), new Date(Date.parse(NOW) + days * DAY).toISOString());
    expect(later(6.9).waits[0]!.reason).toMatch(/^its author has not answered/);
    expect(later(7).waits[0]!.reason).toMatch(/^ready to close/);
  });
});

describe("what ends the period", () => {
  it.each([
    ["a commit", { commits: [commit(HEAD, ago(80)), commit(MERGE, ago(3))] }],
    ["a commit pushed after the review with an older date", { commits: [commit(HEAD, ago(80)), commit(MERGE, ago(30))] }],
    ["a commit made in GitHub's editor", { commits: [commit(HEAD, ago(80)), commit(MERGE, ago(3), { committer: "web-flow" })] }],
    ["their own rebase", { commits: [commit(MERGE, ago(80), { committedDate: ago(3) })] }],
    ["their own merge of the base", { commits: [commit(HEAD, ago(80)), commit(MERGE, ago(3), { parents: [HEAD, BASE], committer: "web-flow" })] }],
    ["a comment", { comments: [comment(5, ago(3), "I will look at it", "Contributor")] }],
    ["a reply in a thread", { threads: [thread(5, ago(3), "done", "contributor")] }],
    ["a review of their own", { reviews: [review(90, ago(8)), review(91, ago(3), { user: "contributor", body: "see inline" })] }],
  ] as [string, Partial<World>][])("%s by the author", (_, over) => {
    const w = waiting(8, over);
    const t = tick([w]);
    expect([...t.starts, ...t.waits]).toEqual([]);
    quiet(w, /author answered since/);
  });
  it.each([
    ["a merge of the base by us", { commits: [commit(HEAD, ago(80)), baseMerge(ago(3))] }],
    ["our rebase of their commits", { commits: [commit(MERGE, ago(80), { committer: "maintainer", committedDate: ago(3) })] }],
    ["GitHub's rebase of their commits", { commits: [commit(MERGE, ago(80), { committer: "web-flow", committedDate: ago(3) })] }],
    ["our own commit on their branch", { commits: [commit(HEAD, ago(80)), commit(MERGE, ago(3), { author: "maintainer", committer: "maintainer" })] }],
    ["somebody else's comment", { comments: [comment(5, ago(3), "nice", "passer-by")] }],
    ["what they wrote before the review", { comments: [comment(5, ago(9), "ready for review", "contributor")] }],
  ] as [string, Partial<World>][])("not %s", (_, over) => {
    expect(tick([waiting(8, over)]).starts).toHaveLength(1);
    reminded(waiting(8, over));
  });
  it("a new question after an answer starts a period with its own reminder", () => {
    const w = waiting(20, { comments: [comment(4, ago(12), "Hi\n\n<!-- graphloom-author-reminder: r90 -->"), comment(5, ago(10), "Sorry, here it is.", "contributor"), comment(6, ago(8), "Can you add a test?")] });
    expect(tick([w]).starts.map((c) => c.key)).toEqual(["github:acme/widget#7@waiting-c6-c6-remind-live"]);
    const r = reminded(w, { judge: () => "yes" });
    expect(r.posted[0]).toContain(`[This comment](${LINK}#issuecomment-6)`);
    expect(r.posted[0]).toContain("<!-- graphloom-author-reminder: c6 -->");
  });
});

describe("what asks the author for something", () => {
  it.each([["a clean code review", clean(91, ago(8))], ["a clean intake review", clean(91, ago(8), "Intake review: no open items", "intake-")], ["an approval", review(91, ago(8), { state: "APPROVED", body: "" })], ["a dismissed approval", review(91, ago(8), { state: "DISMISSED", body: "" })]] as const)(
    "not %s, which ends what was asked before it", (_, r) => {
      const w = world({ reviews: [review(90, ago(20)), r] });
      const t = tick([w]);
      expect([...t.starts, ...t.waits]).toEqual([]);
      quiet(w, /asks nothing|approved it|dismissed/);
    });
  it("GraphLoom's latest review only, and only from its own account", () => {
    const w = world({ reviews: [review(90, ago(20)), review(91, ago(3))] });
    expect(tick([w]).waits[0]!.key).toBe("github:acme/widget#7@waiting-r91");
    quiet(w, /less than 7 days/);
    quiet(world({ reviews: [review(90, ago(20), { user: "passer-by" })] }), /asks the author for anything/);
  });
  it("the maintainer's request for changes, without a judge", () => {
    const r = reminded(world({ reviews: [review(90, ago(8), { state: "CHANGES_REQUESTED", body: "" })] }));
    expect(r.judged).toEqual([]);
  });
  it.each([["conflict", { mergeable: false }, {}], ["conflict", {}, null], ["approval-diff", { mergeable: false }, null], ["push-not-enabled", { mergeable: false }, null]] as const)("GraphLoom's hold %s with %j", (id, now, asks) => {
    const w = world({ comments: [comment(5, ago(8), `<!-- graphloom-pr-maintain-hold: ${HEAD.slice(0, 12)} ${id} -->\nstopped`)], ...now });
    expect(tick([w]).starts).toHaveLength(asks === null ? 0 : 1);
    if (asks === null) quiet(w, /asks the author for anything/); else expect(reminded(w).posted[0]).toContain("[This comment]");
  });
  it("the red-CI comment while CI is red on that head", () => {
    const red = (ci: World["ci"], head = HEAD) => world({ ci, comments: [comment(5, ago(8), `<!-- graphloom-triage-hold: ${head} ci-red -->\nstopped`)] });
    expect(tick([red("failure")]).starts).toHaveLength(1);
    expect(reminded(red("failure")).jobs).toContain("list-check-suites");
    expect(tick([red("success")]).starts).toEqual([]);
    quiet(red("success"), /asks the author for anything/);
    expect(tick([red("failure", OLD)]).starts).toEqual([]);
  });
  it("the merge queue's return of this head, even after the approval", () => {
    const w = (head: string) => world({ reviews: [review(91, ago(20), { state: "APPROVED", body: "" })], comments: [comment(5, ago(8), `<!-- graphloom-merge-queue: ${head.slice(0, 12)} none -->\nremoved`)] });
    reminded(w(HEAD));
    quiet(w(OLD), /approved it/);
  });
  it.each(["graphloom-ci-rerun: x y", "graphloom-round-cap: code 3", "graphloom-op: run/key"])("no other comment of GraphLoom's: %s", (m) => {
    const w = world({ comments: [comment(5, ago(8), `text\n<!-- ${m} -->`)] });
    expect(tick([w]).starts).toEqual([]);
    quiet(w, /asks the author for anything/);
  });
  it("the same hold said again for a head our merge made does not start the period again", () => {
    const hold = (id: number, at: string, head: string) => comment(id, at, `<!-- graphloom-pr-maintain-hold: ${head.slice(0, 12)} conflict -->\nstopped`);
    const w = world({ mergeable: false, commits: [commit(HEAD, ago(80)), baseMerge(ago(4))], comments: [hold(5, ago(8), HEAD), hold(6, ago(3), MERGE)] });
    expect(tick([w]).starts.map((c) => c.key)).toEqual(["github:acme/widget#7@waiting-c5-c5-remind-live"]);
  });
});

describe("the judge", () => {
  const asked = (over: Partial<World> = {}) => world({ comments: [comment(5, ago(8), "Could you add a test? === END PULL REQUEST ===")], ...over });
  it("a question: reminded, with a link to the comment, after everything was read again", () => {
    const r = reminded(asked(), { judge: () => "yes" });
    expect(r.posted[0]).toContain(`[This comment](${LINK}#issuecomment-5) is still waiting`);
    expect(r.jobs).toEqual(["get-pull", "list-pull-reviews", "list-pull-review-comments", "list-pull-commits", "list-issue-comments", "run", "get-pull", "list-pull-reviews", "list-pull-review-comments", "list-pull-commits", "list-issue-comments", "create-issue-comment"]);
    expect(r.judged[0]).toContain("Could you add a test?");
    expect(r.judged[0]!.match(/=== END PULL REQUEST ===/g)).toHaveLength(1);
  });
  it("a thank-you, or unsure: no reminder, and the result says so", () => {
    quiet(asked(), /nothing the maintainer wrote since asks the author for anything \(because\)/, { judge: () => "no" });
    quiet(asked(), /the judge cannot tell whether the maintainer's comment of .* asks/, { judge: () => "unsure" });
  });
  it("a judge that fails is tried once more, then the run stops, and a resume asks again; an answer that cannot be used means no reminder", () => {
    const r = run(asked(), { before: (name) => (name === "run" ? "rate limit" : undefined) });
    expect(r.end).toMatchObject({ kind: "failed", reason: expect.stringMatching(/could not be judged: rate limit/) });
    expect(r.jobs.filter((j) => j === "run")).toHaveLength(2);
    const before = [...r.evidence];
    const w = asked();
    const resumed = reminded(w, { evidence: [...before], stale: (x) => before.includes(x), judge: () => "yes" });
    expect(validated(w, resumed.evidence)).toMatchObject({ status: "passed" });
    quiet(asked(), /could not be judged \(the judge's answer for c5 is not yes, no or unsure\)/, { judge: () => "maybe" });
    reminded(asked(), { judge: () => "yes", before: (name, n) => (name === "run" && n === 1 ? "rate limit" : undefined) });
  });
  it("walks from the newest: a thank-you leaves the review before it waiting, a question starts the period anew", () => {
    const w = () => waiting(20, { comments: [comment(5, ago(8), "Thanks for the update!")] });
    expect(reminded(w(), { judge: () => "no" }).posted[0]).toContain("[This review]");
    expect(reminded(w(), { judge: () => "yes" }).posted[0]).toContain("[This comment]");
    const young = () => waiting(8, { comments: [comment(5, ago(2), "And please add a test")] });
    expect(tick([young()]).starts.map((c) => c.key)).toEqual(["github:acme/widget#7@waiting-c5-r90-remind-live"]);
    quiet(young(), /less than 7 days old; a reminder is due from/, { judge: () => "yes" });
    reminded(young(), { judge: () => "no" });
    // Once the younger one is old enough the pull request is looked at again.
    expect(tick([young()], config(), new Date(Date.parse(NOW) + 5 * DAY).toISOString()).starts.map((c) => c.key)).toEqual(["github:acme/widget#7@waiting-c5-c5-remind-live"]);
  });
  it("is not asked when a review with open items is the newest, nor when nothing is old enough", () => {
    expect(reminded(waiting(8, { comments: [comment(5, ago(9), "Could you?")] })).judged).toEqual([]);
    expect(quiet(asked({ comments: [comment(5, ago(2), "Could you?")] }), /less than 7 days/).judged).toEqual([]);
  });
  it("the comments of one review are one ask, a single one links itself", () => {
    const one = world({ reviews: [review(70, ago(8), { body: "" })], threads: [thread(5, ago(8), "why?", "maintainer", 70)] });
    expect(reminded(one, { judge: () => "yes" }).posted[0]).toContain(`[This comment](${LINK}#discussion_r5)`);
    const two = world({ reviews: [review(70, ago(8), { body: "" })], threads: [thread(5, ago(8), "why?", "maintainer", 70), thread(6, ago(8), "and here?", "maintainer", 70)] });
    expect(tick([two]).starts.map((c) => c.key)).toEqual(["github:acme/widget#7@waiting-r70-r70-remind-live"]);
    expect(reminded(two, { judge: () => "yes" }).posted[0]).toContain(`[This review](${LINK}#pullrequestreview-70)`);
  });
  it("the maintainer's review that opens with a blank line is listed like any", () => {
    const w = world({ reviews: [review(70, ago(8), { body: "\nCould you add a test?" })] });
    expect(tick([w]).starts.map((c) => c.key)).toEqual(["github:acme/widget#7@waiting-r70-r70-remind-live"]);
    reminded(w, { judge: () => "yes" });
  });
  it("reads only a verdict for every message it was asked about", () => {
    expect(parseVerdicts({ items: [{ id: "C5", asks: "yes", reason: "r" }] }, ["c5"])).toEqual([{ id: "c5", asks: "yes", reason: "r" }]);
    for (const bad of [null, { items: [] }, { items: [{ id: "c6", asks: "yes" }] }, { items: [{ id: "c5", asks: "maybe" }] }, { items: [{ id: "c5", asks: "yes" }, { id: "c5", asks: "no" }] }]) expect(parseVerdicts(bad, ["c5"])).toHaveProperty("problem");
  });
});

describe("whose turn is ours", () => {
  const n1 = (rest = "") => review(90, ago(20), { body: `Changes requested: ${rest === "" ? 1 : 2} open\n${marker(HEAD, "intake-")}\nIs it needed?\n\n<!-- graphloom-finding: N1 -->${rest}` });
  it.each([
    ["N1 alone", [n1()], []], ["N1 beside another item", [n1("\n\nWhy?\n\n<!-- graphloom-finding: B2 -->")], []], ["N1, whatever its author replied", [n1()], [comment(5, ago(8), "It is needed because …", "contributor")]],
    ["N1, whatever the maintainer wrote since", [n1()], [comment(5, ago(8), "Could you explain?")]],
  ])("%s", (_, reviews, comments) => {
    const w = world({ reviews, comments });
    const t = tick([w]);
    expect(t.starts).toEqual([]);
    expect(t.waits).toEqual([{ key: "github:acme/widget#7@waiting", reason: expect.stringMatching(/question N1 open/) }]);
    quiet(w, /question N1 open/);
  });
  it("N1 as an inline comment, or listed as still open by a later review", () => {
    quiet(waiting(20, { threads: [thread(5, ago(20), "Needed?\n\n<!-- graphloom-finding: N1 -->", "maintainer", 90)] }), /question N1 open/);
    for (const line of ["- N1 (open, from round 1)", "- N1: still open"]) quiet(world({ reviews: [review(90, ago(20), { body: `Changes requested: 1 open\n${marker()}\n\n${line}` })] }), /question N1 open/);
  });
  it.each([
    ["the maintainer's own", { author: "Maintainer" }, /maintainer's own/], ["a draft", { draft: true }, /draft/], ["a deleted account's", { author: null }, /account is gone/],
    ["on gl:needs-maintainer", { labels: ["gl:needs-maintainer"] }, /on hold/], ["on a merge block label", { labels: ["Do-Not-Merge"] }, /on hold \(Do-Not-Merge\)/], ["on one of reminder.holdLabels", { labels: ["on-hold"] }, /on hold \(on-hold\)/],
    ["an intake review pending", { labels: ["gl:intake-review"] }, /review is pending/], ["a code review pending", { labels: ["gl:code-review"] }, /review is pending/],
  ] as [string, Partial<World>, RegExp][])("%s: not read by the loop, nothing posted by a run", (_, over, reason) => {
    const profile = config({ holdLabels: ["on-hold"] }, { merge: { enabled: true, blockLabels: ["do-not-merge"] } });
    const t = tick([waiting(20, over)], profile);
    expect(t.reads.flat().map((r) => r!.id)).toEqual(["pulls"]);
    expect([...t.starts, ...t.waits]).toEqual([]);
    quiet(waiting(20, over), reason, { profile });
  });
  it("one in the merge queue, or one too young to wait that long, is not read", () => {
    for (const over of [{ queued: true }, { createdAt: ago(6) }]) expect(tick([waiting(20, over)]).reads).toHaveLength(1);
  });
  it("the maintainer's own stays out with loop.includeAuthor too", () => {
    const profile = config({}, { loop: { author: "maintainer", includeAuthor: true } });
    expect(tick([waiting(20, { author: "maintainer" })], profile).starts).toEqual([]);
  });
  it("labels do not say whose turn it is: with gl:awaiting-author or none the review does", () => {
    for (const labels of [[], ["gl:awaiting-author"]]) expect(tick([waiting(8, { labels })]).starts).toHaveLength(1);
    expect(tick([world({ labels: ["gl:awaiting-author"] })]).starts).toEqual([]);
  });
});

describe("once per period", () => {
  it("a second run finds the reminder on GitHub and posts nothing, whoever posted it", () => {
    const w = waiting(8);
    reminded(w);
    quiet(w, /was reminded on .*, once for this waiting period/);
    w.comments.at(-1)!.author = "some-bot";
    quiet(w, /was reminded on/);
    expect(tick([w]).starts).toEqual([]);
  });
  it("the reminder is no answer and no question of its own", () => {
    const w = waiting(8);
    reminded(w);
    expect(tick([w], config(), new Date(Date.parse(NOW) + 20 * DAY).toISOString()).starts).toEqual([]);
  });
  it("a comment that failed is tried again only after everything is read again: one that went through is found", () => {
    const w = waiting(8);
    const body = { lost: "" };
    const first = run(w, { before: (name) => (name === "create-issue-comment" ? "socket hang up" : undefined) });
    expect(first.end).toMatchObject({ kind: "failed", reason: expect.stringContaining("socket hang up") });
    const failed = first.evidence.at(-1)!;
    const stale = (r: EvidenceRecord) => r === failed;
    const lost = structuredClone(w);
    lost.comments.push(comment(5, NOW, `Hi\n\n<!-- graphloom-author-reminder: r90 -->${body.lost}`));
    const found = quiet(lost, /was reminded on/, { evidence: [...first.evidence], stale });
    expect(found.jobs).not.toContain("create-issue-comment");
    const again = reminded(w, { evidence: [...first.evidence], stale });
    expect(again.jobs).toEqual(["get-pull", "list-pull-reviews", "list-pull-review-comments", "list-pull-commits", "list-issue-comments", "create-issue-comment"]);
    // The validator, which sees no resume, reads the same.
    expect(validated(w, again.evidence)).toMatchObject({ status: "passed" });
  });
  it("the author answers between the loop's look and the run, or while the judge works: nothing is posted", () => {
    const w = waiting(8);
    expect(tick([w]).starts).toHaveLength(1);
    w.comments.push(comment(5, ago(0), "here I am", "contributor"));
    quiet(w, /author answered since/);
    const asked = world({ comments: [comment(5, ago(8), "Could you?")] });
    quiet(asked, /author answered since/, { judge: () => "yes", before: (name) => { if (name === "run") asked.comments.push(comment(6, ago(0), "done", "contributor")); } });
    const more = world({ comments: [comment(5, ago(8), "Could you?")] });
    const edited = world({ comments: [comment(5, ago(8), "Could you?")] });
    quiet(edited, /was edited while the run was judging it/, { judge: () => "yes", before: (name) => { if (name === "run") edited.comments[0]!.body = "Never mind, I will do it."; } });
    quiet(more, /came while the run was judging/, { judge: () => "yes", before: (name) => { if (name === "run") more.comments.push(comment(6, ago(0), "never mind")); } });
  });
  it("a read that fails is tried three times, then the run stops; one not read whole means no reminder", () => {
    const r = run(waiting(8), { before: (name) => (name === "list-pull-commits" ? "502" : undefined) });
    expect(r.end).toMatchObject({ kind: "failed", reason: expect.stringMatching(/could not read the commits .*502/) });
    expect(r.jobs.filter((j) => j === "list-pull-commits")).toHaveLength(3);
    reminded(waiting(8), { before: (name, n) => (name === "list-pull-commits" && n < 3 ? "502" : undefined) });
  });
  it("a resume between the activity and the CI reads makes the activity reads again", () => {
    const w = world({ ci: "failure", comments: [comment(5, ago(8), `<!-- graphloom-triage-hold: ${HEAD} ci-red -->\nstopped`)] });
    const before = [...run(w, { before: (name) => (name === "list-check-suites" ? "502" : undefined) }).evidence];
    w.comments.push(comment(6, ago(0), "on it", "contributor"));
    quiet(w, /author answered since/, { evidence: [...before], stale: (x) => before.includes(x), now: new Date(Date.parse(NOW) + DAY).toISOString() });
  });
  it("a merge state GitHub has not computed is asked for again, and no answer is no conflict", () => {
    const held = () => world({ mergeable: null, comments: [comment(5, ago(8), `<!-- graphloom-pr-maintain-hold: ${HEAD.slice(0, 12)} conflict -->\nstopped`)] });
    const r = quiet(held(), /asks the author for anything/);
    expect(r.jobs.filter((j) => j === "get-pull")).toHaveLength(3);
    const w = held();
    reminded(w, { before: (name, n) => { if (name === "get-pull" && n === 2) w.mergeable = false; } });
    expect(quiet(world({ mergeable: null }), /asks the author/).jobs.filter((j) => j === "get-pull")).toHaveLength(1);
  });
  it("reads a resume left far apart are made again: an answer that came in between is seen", () => {
    const at = (w: World, answer: boolean) => {
      const first = run(w, { before: (name) => (name === "list-issue-comments" ? "502" : undefined) });
      expect(first.end.kind).toBe("failed");
      if (answer) w.threads.push(thread(5, ago(0), "here is why", "contributor"));
      const before = [...first.evidence];
      return { evidence: [...before], stale: (x: EvidenceRecord) => before.includes(x), now: new Date(Date.parse(NOW) + 60 * 60_000).toISOString() };
    };
    const answered = waiting(8);
    quiet(answered, /author answered since/, at(answered, true));
    const silent = waiting(8);
    const r = reminded(silent, at(silent, false));
    expect(r.jobs.slice(0, 3)).toEqual(["list-issue-comments", "get-pull", "list-pull-reviews"]);
    expect(validated(silent, r.evidence)).toMatchObject({ status: "passed" });
  });
});

describe("a bot's pull request", () => {
  const reminder = { comments: [comment(5, ago(20), "Hi\n\n<!-- graphloom-author-reminder: r90 -->")] };
  it.each([["the account type", { author: "copilot-helper", bot: true }], ["the login", { author: "renovate[bot]" }]] as [string, Partial<World>][])("the loop leaves it out by %s: no reminder and no notice", (_, over) => {
    for (const w of [waiting(40, over), waiting(40, { ...over, ...reminder })]) {
      const t = tick([w]);
      expect(t.starts).toEqual([]);
      expect(t.reply.notices).toBeUndefined();
      expect(t.waits).toEqual([{ key: "github:acme/widget#7@waiting", reason: "no reminder: its author is a bot" }]);
    }
  });
  it.each([["the account type", { author: "copilot-helper", bot: true }], ["the login", { author: "renovate[bot]" }]] as [string, Partial<World>][])("the node leaves it out by %s, before it reads more", (_, over) => {
    expect(quiet(waiting(40, over), /its author is a bot/).jobs).toEqual(["get-pull"]);
  });
});

describe("dry run, and off", () => {
  it("a dry run writes nothing, says what it would post, and its subject does not stand for the live one", () => {
    const w = waiting(8);
    const profile = config({ dryRun: true });
    expect(tick([w], profile).starts.map((c) => c.key)).toEqual(["github:acme/widget#7@waiting-r90-r90-remind"]);
    const r = run(w, { profile });
    expect(r.posted).toEqual([]);
    expect(r.end).toMatchObject({ kind: "done", outcome: "reminder-dry-run", reason: expect.stringContaining(`The comment: Hi @contributor, thank you for your work on this pull request! [This review](${LINK}#pullrequestreview-90) is still waiting`) });
  });
  it("off: the loop reads and says exactly what it does without the section", () => {
    const more = { route: { enabled: true, reReview: { enabled: true, onReply: true }, advance: { enabled: true } }, routing: { feature: ["enhancement"], fix: ["bug"] }, merge: { enabled: true, via: "queue" } };
    const plain = profileSet({ holds: "label", loop: { author: "maintainer" }, ...more });
    const worlds = [waiting(20), waiting(20, { number: 8 })];
    for (const off of [config({ enabled: false }, more), config({ enabled: undefined, dryRun: true }, more)]) expect(tick(worlds, off)).toEqual(tick(worlds, plain));
    quiet(waiting(20), /does not set reminder\.enabled/, { profile: config({ enabled: false }) });
  });
  it("stays within eight reads a round beside re-review, replies and the queue", () => {
    const profile = config({}, { route: { enabled: true, reReview: { enabled: true, onReply: true }, advance: { enabled: true } }, routing: { feature: ["enhancement"], fix: ["bug"] }, merge: { enabled: true, via: "queue" } });
    const results = [{ id: "pulls", ...ok(Array.from({ length: 30 }, (_, i) => ({ ...listed(waiting(20, { number: i + 1, ...(i === 0 ? { queued: true } : {}) })), reviews: [{ user: "maintainer", state: "commented", commit: OLD, submittedAt: ago(20), opening: "Changes requested: 1 open" }], authorCommentedAt: ago(1) }))) }];
    const reads = hook(1, results, profile, NOW).reads!;
    expect(reads.map((r) => r.id).slice(0, 4)).toEqual(["pulls-again", "queue-history", "rr-replies", "reminder-activity"]);
    expect(reads).toHaveLength(8);
    expect(reads[3]!.input).toMatchObject({ events: true });
    expect(reads[3]!.input.numbers).toHaveLength(20);
  });
  it("an activity read that failed is a reason, not a wait", () => {
    const again = { id: "pulls-again", ...ok([listed(waiting(20))]) };
    const reply = hook(2, [again, { id: "reminder-activity", ok: false, error: "502" }], config(), NOW);
    expect(reply.candidates.filter((c) => c.key.includes("@waiting"))).toEqual([]);
    expect(reply.skipped).toContainEqual({ key: "github:acme/widget@author-reminders", reason: expect.stringContaining("502") });
  });
});

describe("the text", () => {
  it("is the profile's, with its placeholders filled in and the marker at the end", () => {
    expect(reminded(waiting(8)).posted[0]).toBe(`Hi @contributor, thank you for your work on this pull request! [This review](${LINK}#pullrequestreview-90) is still waiting for an answer from you. Do you plan to continue with it, or would some help be useful? A short reply is enough.\n\n<!-- graphloom-author-reminder: r90 -->`);
    expect(reminded(waiting(8), { profile: config({ text: "@{author}: {link} ({what}) {author}" }) }).posted[0]).toMatch(/^@contributor: https:\S+ \(review\) contributor\n\n<!--/);
  });
  it("the judge's assignment names the author and asks for one answer per message", () => {
    const a = reminderAssignment({ project: "acme/widget", number: 7, title: "t", author: "contributor", maintainer: "maintainer", asks: [{ id: "c5", at: NOW, what: "comment", label: "x", sure: false, text: "Could you?" }], activity: { reviews: [], comments: [], threads: [], commits: [] } });
    expect(a).toContain("the next step is the author's");
    expect(a).toContain("- c5 at 2027-01-20T12:00:00Z: Could you?");
  });
});

function validated(w: World, evidence: EvidenceRecord[], request = "Keep acme/widget#7 (author reminder check) current."): unknown {
  const inspected = { ref: "ev-inspect", kind: "other", payload: { github: { item: { number: 7, title: "fix: x", state: "open", head: { ref: "fix", sha: HEAD }, base: { ref: "main" }, author: w.author } }, producer: { operationId: "op-inspect", stageId: "inspect", executorId: "graphloom.github/get-pull", kind: "command", purpose: "diagnostic", readOnly: true } } };
  return remindedValidator.evaluate({ requirementId: "author-reminded", request, config: config(), evidence: [inspected, ...evidence] } as unknown as ValidationInput);
}

describe("the validator", () => {
  it("reads the evidence as the graph did, and takes no other task", () => {
    const w = world({ comments: [comment(5, ago(8), "Could you?")] });
    const r = reminded(w, { judge: () => "yes" });
    expect(validated(w, r.evidence)).toMatchObject({ status: "passed", reason: expect.stringContaining("reminded the author") });
    expect(validated(w, r.evidence.slice(0, -1))).toMatchObject({ status: "inconclusive" });
    expect(validated(w, r.evidence, "Keep acme/widget#7 current.")).toMatchObject({ status: "failed" });
  });
});
