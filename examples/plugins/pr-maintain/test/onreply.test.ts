// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/** `route.reReview.onReply` (docs/design-pr-maintain.md §16.6): the author's reply to an open item asks for a re-review, without a commit. */
import type { EvidenceRecord, LoopCandidatesInput, LoopCandidatesReply } from "@graphloom/sdk";
import { describe, expect, it } from "vitest";
import { authorReplies, graphloomReviews, listedReplies, loopCandidates, parseMaintainProfile, REREVIEW_CONTRACT, rereviewing, type OpenItem } from "../src/index.js";
import type { PullSnapshot } from "../src/evidence.js";
import { profileSet } from "./fixture.js";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const REVIEWED_AT = "2026-12-31T14:29:44Z";
const REPLIED_AT = "2026-12-31T17:48:02Z";
const NOW = "2027-01-01T10:00:00.000Z";

const set = (reReview: Record<string, unknown> = {}, route: Record<string, unknown> = {}, more: Record<string, unknown> = {}) =>
  profileSet({
    holds: "label", loop: { author: "maintainer" }, routing: { feature: ["enhancement"], fix: ["bug"] },
    ci: { approveWhen: "approved", autoApprove: true, trustedWorkflows: [".github/workflows/ci.yml"] },
    route: { enabled: true, ci: "ignore", advance: { enabled: true }, ...route, reReview: { enabled: true, onReply: true, ...reReview } },
    ...more,
  });

const body = (items: string, head = HEAD, graph = "intake-review", open = 1): string => `Changes requested: ${open} open\n<!-- graphloom-${graph}: ${head} nonce -->\n${items}`;
const B2 = "Is the old behavior intended?\n\n<!-- graphloom-finding: B2 -->";
/** #1654's shape: one open item, in the review's body, which has no thread. */
const inBody = { id: 90, user: "maintainer", state: "COMMENTED", body: body(B2), bodyTruncated: false, commitId: HEAD, submittedAt: REVIEWED_AT, url: "https://x/90" };
/** #1657's: the one open item is an inline comment. */
const inThread = { ...inBody, body: body("See the comment below.") };
const root = (id: string, commentId = 500) => ({ id: commentId, reviewId: 90, inReplyTo: null, path: "a.go", line: 3, body: `Why?\n\n<!-- graphloom-finding: ${id} -->`, user: "maintainer", url: `https://github.com/acme/widget/pull/1#discussion_r${commentId}`, createdAt: REVIEWED_AT });

describe("the profile", () => {
  it("is off unless asked for, and a boolean", () => {
    expect(parseMaintainProfile(set({ onReply: false })).maintain.route?.reReview).not.toHaveProperty("onReply");
    expect(parseMaintainProfile(set()).maintain.route?.reReview?.onReply).toBe(true);
    expect(() => parseMaintainProfile(set({ onReply: "yes" }))).toThrow(/route\.reReview\.onReply must be true or false/);
  });
});

describe("the loop", () => {
  const pull = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    number: 1, author: "contributor", draft: false, labels: ["bug"], headRef: "fix", headSha: HEAD, headRepository: "fork/widget", crossRepository: true, baseRef: "main", baseSha: "c".repeat(40),
    mergeable: "mergeable", mergeState: "blocked", milestone: { number: 1, title: "0.9.0" }, files: ["a.go"], fileTotal: 1, fileRenames: 0,
    reviews: [{ user: "maintainer", state: "commented", commit: HEAD, association: "OWNER", submittedAt: REVIEWED_AT, opening: body("").slice(0, 300) }], authorCommentedAt: REPLIED_AT, ...over,
  });
  type Reply = { candidates: { key: string; taskArgs: string[] }[]; skipped?: { key: string; reason: string }[]; reads?: { id: string; executor: string; input: Record<string, unknown> }[] };
  const ok = (items: unknown[]) => ({ ok: true, output: { github: { items, page: { complete: true } } } });
  const tick = (results: unknown[], profile: unknown = set(), now = NOW): Reply => loopCandidates({ protocol: 1, profile, now, round: 1, results } as LoopCandidatesInput) as LoopCandidatesReply as Reply;
  const first = (items: unknown[], profile: unknown = set()): Reply => tick([{ id: "pulls", ...ok(items) }], profile);
  const conversation = (id: number, at = REPLIED_AT) => ({ id, kind: "conversation", at });
  const thread = (id: number, at = REPLIED_AT, over: Record<string, unknown> = {}) => ({ id, kind: "thread", at, rootId: 500, reviewId: 90, ...over });
  const commit = (sha: string, at: string) => ({ sha, parents: ["0".repeat(40)], message: "fix", author: "contributor", authoredDate: at, committedDate: at });
  const unchanged = [commit(HEAD, "2026-12-30T00:00:00Z")];
  const second = (o: { comments?: unknown[] | null | undefined; reviews?: unknown[]; commits?: unknown[]; profile?: unknown; now?: string; pull?: Record<string, unknown> }): Reply =>
    tick([
      { id: "pulls-again", ...ok([pull(o.pull)]) },
      ...(o.comments === null ? [{ id: "rr-replies", ok: false, error: "GraphQL 502" }] : o.comments === undefined ? [] : [{ id: "rr-replies", ...ok([{ number: 1, headSha: HEAD, author: "contributor", authorComments: o.comments }]) }]),
      { id: "rr-reviews-1", ...ok(o.reviews ?? [inBody]) },
      { id: "rr-commits-1", ...ok(o.commits ?? unchanged) },
    ], o.profile, o.now);
  const key = (reply: string, more = "-any-live") => `github:acme/widget#1@${HEAD.slice(0, 12)}-rereview-${HEAD.slice(0, 12)}-reply-${reply}${more}`;
  const reasons = (r: Reply): string => JSON.stringify(r.skipped ?? []);

  it("off: the listing is asked as before, and a review of the head is read only as Advance reads it", () => {
    const off = set({ onReply: false });
    const zero = loopCandidates({ protocol: 1, profile: off, now: NOW, round: 0, results: [] } as LoopCandidatesInput) as unknown as Reply;
    expect(zero.reads![0]!.input).not.toHaveProperty("authorActivity");
    expect((loopCandidates({ protocol: 1, profile: set(), now: NOW, round: 0, results: [] } as LoopCandidatesInput) as unknown as Reply).reads![0]!.input).toMatchObject({ authorActivity: true });
    expect(first([pull({ labels: ["bug", "gl:awaiting-author"] })], off).reads).toBeUndefined();
    expect(first([pull()], off).reads!.map((r) => r.id)).toEqual(["pulls-again", "rr-reviews-1", "rr-commits-1"]);
    const d = second({ profile: off, comments: [conversation(7)] });
    expect(d.candidates).toEqual([]);
    expect(reasons(d)).toContain("no commit by the author since (merges of the base and rebases do not count)\"");
  });

  it("reads the author's comments in one read beside the others, and stays within eight", () => {
    const sha = (n: number): string => String(n).repeat(40);
    const many = [1, 2, 3, 4, 5].map((n) => pull({ number: n, headSha: sha(n), reviews: [{ user: "maintainer", state: "commented", commit: sha(n), submittedAt: REVIEWED_AT, opening: body("").slice(0, 300) }] }));
    const { reads } = first(many);
    expect(reads!.map((r) => r.id.replace(/-\d$/, ""))).toEqual(["pulls-again", "rr-replies", "rr-reviews", "rr-commits", "rr-reviews", "rr-commits", "rr-reviews", "rr-commits"]);
    expect(reads![1]).toMatchObject({ executor: "graphloom.github/list-pull-activity", input: { authorComments: true } });
    expect(reads![1]!.input.numbers).toHaveLength(3);
    const queued = set({}, {}, { merge: { enabled: true, via: "queue" } });
    const ready = pull({ number: 9, headSha: sha(9), mergeState: "clean", mergeQueueEnabled: true, checkSuites: [{ status: "completed", conclusion: "success" }], reviews: [{ user: "maintainer", state: "approved", commit: sha(9), association: "OWNER" }] });
    const both = first([...many, ready], queued).reads!;
    expect(both.map((r) => r.id)).toContain("queue-history");
    expect(both).toHaveLength(7);
  });

  it("looks at a reviewed head only when its author may have replied: not before the review, nor to one that left nothing open", () => {
    const plain = set({}, { advance: undefined });
    const asks = (over: Record<string, unknown>): boolean => first([pull(over)], plain).reads !== undefined;
    const review = (over: Record<string, unknown>) => [{ user: "maintainer", state: "commented", commit: HEAD, association: "OWNER", submittedAt: REVIEWED_AT, opening: body("").slice(0, 300), ...over }];
    expect(asks({})).toBe(true);
    expect(asks({ authorCommentedAt: null })).toBe(false);
    expect(asks({ authorCommentedAt: "2026-12-31T14:00:00Z" })).toBe(false);
    expect(asks({ reviews: review({ opening: `Review passed\n<!-- graphloom-review: ${HEAD} n -->` }) })).toBe(false);
    // The maintainer answered too: the latest review of that account is not GraphLoom's, so the reviews are read.
    expect(asks({ reviews: review({ submittedAt: "2026-12-31T20:00:00Z", opening: "" }) })).toBe(true);
    for (const labels of [["bug", "gl:intake-review"], ["bug", "gl:needs-maintainer"]]) expect(asks({ labels })).toBe(false);
  });

  it("a conversation comment (#1654) and a reply in an item's thread (#1657) are each a subject that names the reply", () => {
    expect(second({ comments: [conversation(7)] }).candidates).toEqual([{ key: key("c7"), taskArgs: [`acme/widget#1 at ${HEAD} (re-review check)`] }]);
    expect(second({ comments: [thread(8)], reviews: [inThread] }).candidates.map((c) => c.key)).toEqual([key("t8")]);
    expect(second({ comments: [conversation(7)], pull: { labels: ["bug", "gl:awaiting-author"] } }).candidates.map((c) => c.key)).toEqual([key("c7")]);
  });

  it("a reply older than the review, or in the thread of something else, is none; an earlier item the review lists as open counts", () => {
    const none = second({ comments: [conversation(7, "2026-12-31T14:00:00Z"), thread(8, REPLIED_AT, { reviewId: 12, rootId: 77 })] });
    expect(none.candidates).toEqual([]);
    expect(reasons(none)).toContain("and no reply by the author to an open item or in the conversation");
    const listed = { ...inBody, body: body(`${B2}\n- Q1: still open ([earlier comment](https://github.com/acme/widget/pull/1#discussion_r77))`) };
    expect(second({ comments: [thread(8, REPLIED_AT, { reviewId: 12, rootId: 77 })], reviews: [listed] }).candidates.map((c) => c.key)).toEqual([key("t8")]);
  });

  it("the batch: waits for the quiet period after the last reply, is one subject however often it is offered, and a later reply is another", () => {
    const at = (now: string, ...comments: unknown[]) => second({ comments, now });
    expect(reasons(at("2026-12-31T18:30:00.000Z", conversation(7)))).toContain("re-review waits for the author's replies to settle: last reply at 2026-12-31T17:48:02Z, listed from 2026-12-31T18:48:02.000Z");
    const later = conversation(9, "2026-12-31T18:40:00Z");
    expect(reasons(at("2026-12-31T19:00:00.000Z", conversation(7), later))).toContain("last reply at 2026-12-31T18:40:00Z");
    const batch = ["2026-12-31T19:40:00.000Z", "2026-12-31T20:40:00.000Z"].map((now) => at(now, conversation(7), later).candidates[0]!.key);
    expect(batch).toEqual([key("c9"), key("c9")]);
    expect(at(NOW, conversation(7), later, conversation(11, "2027-01-01T01:00:00Z")).candidates[0]!.key).toBe(key("c11"));
  });

  it("commits and replies together: the quiet period runs from the later of the two, and the subject still names the reply", () => {
    const old = { ...inBody, body: body(B2, OLD), commitId: OLD };
    const pushed = [commit(OLD, "2026-12-30T00:00:00Z"), commit(HEAD, "2026-12-31T20:00:00Z")];
    const o = { comments: [conversation(7)], reviews: [old], commits: pushed, pull: { reviews: [{ user: "maintainer", state: "commented", commit: OLD }] } };
    expect(reasons(second({ ...o, now: "2026-12-31T20:30:00.000Z" }))).toContain("last commit at 2026-12-31T20:00:00Z");
    expect(second(o).candidates[0]!.key).toBe(`github:acme/widget#1@${HEAD.slice(0, 12)}-rereview-${OLD.slice(0, 12)}-reply-c7-any-live`);
    expect(second({ ...o, comments: [] }).candidates[0]!.key).toBe(`github:acme/widget#1@${HEAD.slice(0, 12)}-rereview-${OLD.slice(0, 12)}-any-live`);
  });

  it("starts nothing when the comments could not be read: a subject without the reply could be judged twice", () => {
    for (const comments of [null, undefined]) {
      const r = second({ comments });
      expect(r.candidates).toEqual([]);
      expect(reasons(r)).toContain("the author's comments could not be read");
    }
  });

  it("the round caps count, each for its own stage", () => {
    const rounds = (graph: string) => [1, 2, 3].map((id) => ({ ...inBody, id, body: body(B2, HEAD, graph), submittedAt: `2026-12-31T1${id}:00:00Z` }));
    expect(second({ comments: [conversation(7)], reviews: rounds("intake-review") }).candidates[0]!.key).toBe(key("c7", "-any-cap-live"));
    expect(second({ comments: [conversation(7)], reviews: rounds("review") }).candidates[0]!.key).toBe(key("c7", "-any-cap-live"));
    expect(second({ comments: [conversation(7)], reviews: rounds("review"), profile: set({ maxCodeReviews: 4 }) }).candidates[0]!.key).toBe(key("c7"));
  });

  it("the necessity question stays the maintainer's, and the reason says the author replied", () => {
    const r = second({ comments: [conversation(7)], reviews: [{ ...inBody, body: body("Is it needed?\n\n<!-- graphloom-finding: N1 -->") }] });
    expect(r.candidates).toEqual([]);
    expect(reasons(r)).toMatch(/necessity question N1 open and the author has replied since \(1 reply, the last in the conversation at [^)]*\): held for the maintainer/);
  });

  it("the maintainer's own pull request is not read, replied or not (route.includeAuthor false)", () => {
    const profile = set({}, { includeAuthor: false }, { loop: { author: "maintainer", includeAuthor: true } });
    expect(first([pull({ author: "Maintainer" })], profile).reads).toBeUndefined();
    expect(first([pull()], profile).reads).toBeDefined();
  });

  it("other work of the head is still offered when the check holds", () => {
    const due = { milestone: null };
    expect(second({ comments: [conversation(7, "2027-01-01T09:30:00Z")], pull: { ...due, labels: ["bug", "gl:awaiting-author"] } }).candidates.map((c) => c.key)).toEqual([`github:acme/widget#1@${HEAD.slice(0, 12)}`]);
  });
});

describe("the run", () => {
  let seq = 0;
  const job = (executorId: string, github: Record<string, unknown>): EvidenceRecord[] => [{ ref: `ev-${++seq}`, kind: "other", payload: { github, producer: { operationId: `op-${seq}`, stageId: "rereview", purpose: "diagnostic", readOnly: true, kind: "command", executorId } } }];
  const list = (id: string, items: unknown[]) => job(`graphloom.github/${id}`, { items, page: { complete: true } });
  const pull = (author = "contributor"): PullSnapshot => ({
    number: 1, title: "fix: x", body: "", state: "open", merged: false, draft: false, url: "", headRef: "fix", headSha: HEAD, headRepository: "fork/widget", baseRef: "main", baseRepository: "acme/widget",
    author, labels: ["bug"], milestone: null, maintainerCanModify: true, mergeable: true, mergeableState: "blocked", closes: [],
  });
  const comment = (over: Record<string, unknown> = {}) => ({ id: 7, author: "contributor", createdAt: REPLIED_AT, body: "The old behavior was a mistake; see the issue.", ...over });
  const reply = (over: Record<string, unknown> = {}) => ({ id: 501, reviewId: 91, inReplyTo: 500, path: "a.go", line: 3, body: "Because the cache is shared.", user: "contributor", createdAt: REPLIED_AT, ...over });
  const files = list("list-pull-files", [{ path: "a.go", status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1 @@\n+x" }]);
  const verdict = (id: string, status: string): EvidenceRecord[] => [{ ref: `ev-${++seq}`, kind: "other", resultSchema: REREVIEW_CONTRACT, payload: { codingAgent: { status: "completed", output: { items: [{ id, status, evidence: "the author's reason" }], summary: "s" } }, producer: { operationId: `op-${seq}`, stageId: "rereview", purpose: "diagnostic", readOnly: true, kind: "agent", executorId: "graphloom.coding-agent/run" } } } as EvidenceRecord];
  const until = (o: { reviews?: unknown[]; threads?: unknown[]; conversation?: unknown[] }): EvidenceRecord[] => [
    ...job("graphloom.github/get-pull", { item: { state: "open", draft: false, head: { sha: HEAD }, labels: ["bug"] } }),
    ...list("list-pull-reviews", o.reviews ?? [inBody]),
    ...list("list-pull-commits", [{ sha: HEAD, parents: ["0".repeat(40)], message: "fix", author: "contributor", authoredDate: "2026-12-30T00:00:00Z", committedDate: "2026-12-30T00:00:00Z" }]),
    ...list("list-pull-review-comments", o.threads ?? []),
    ...list("list-issue-comments", o.conversation ?? []),
    ...files,
  ];
  const run = (evidence: EvidenceRecord[], profile: unknown = set(), p = pull()) => rereviewing(evidence, p, parseMaintainProfile(profile));
  const moved = (d: ReturnType<typeof run>): Record<string, unknown> => (d.kind === "job" ? (d.job.input as Record<string, unknown>) : { notAJob: d });

  it("a body item answered in the conversation (#1654): the judge reads the reply, and the label is asked for, once per review", () => {
    const evidence = until({ conversation: [comment()] });
    const judge = run(evidence);
    expect(judge).toMatchObject({ kind: "judge", request: { assignment: expect.stringMatching(/The author is contributor: only their replies answer an item\.[\s\S]*=== BEGIN[\s\S]*Is the old behavior intended\?[\s\S]*Commits since the review \(0\):\n\(none\)[\s\S]*- contributor at 2026-12-31T17:48:02Z: The old behavior was a mistake/) } });
    const write = moved(run([...evidence, ...verdict("B2", "answered")]));
    expect(write).toMatchObject({ from: "", to: "gl:intake-review", expectedHead: HEAD, idempotencyKey: `rereview-${HEAD.slice(0, 12)}-intake-review-r90` });
    // The next round's review of the same head is another id, so its write is another.
    const next = moved(run([...until({ reviews: [inBody, { ...inBody, id: 95, submittedAt: "2026-12-31T16:00:00Z" }], conversation: [comment()] }), ...verdict("B2", "answered")]));
    expect(next.idempotencyKey).toBe(`rereview-${HEAD.slice(0, 12)}-intake-review-r95`);
  });

  it("an inline item answered in its thread: the reply is under the item", () => {
    const evidence = until({ reviews: [inThread], threads: [root("Q1"), reply()] });
    expect(run(evidence)).toMatchObject({ kind: "judge", request: { assignment: expect.stringMatching(/- Q1 \(a\.go:3\): Why\?\n  Replies on its thread:\n  - contributor at 2026-12-31T17:48:02Z: Because the cache is shared\./) } });
    const code = { ...inThread, body: body("", HEAD, "review") };
    expect(moved(run([...until({ reviews: [code], threads: [root("F1"), reply()] }), ...verdict("F1", "answered")])).to).toBe("gl:code-review");
  });

  it("the reason of a request names the replies", () => {
    const d = run([...until({ conversation: [comment()] }), ...verdict("B2", "answered")], set({ dryRun: true }));
    expect(d).toMatchObject({ kind: "done", outcome: "re-review-dry-run", reason: expect.stringContaining("with 1 reply since: B2 answered") });
  });

  it("no reply that counts: someone else's (#1667), the maintainer's, one before the review, an empty one, GraphLoom's, one in another thread", () => {
    const held = (o: Parameters<typeof until>[0], p = pull()) => expect(run(until(o), set(), p)).toMatchObject({ kind: "done", outcome: "re-review-waiting", reason: expect.stringContaining("no reply by the author to an open item or in the conversation") });
    for (const over of [{ author: "stranger" }, { author: "maintainer" }, { createdAt: "2026-12-31T14:00:00Z" }, { body: " \n" }, { body: "x\n<!-- graphloom-op: r/k -->" }]) held({ conversation: [comment(over)] });
    for (const over of [{ user: "maintainer" }, { createdAt: REVIEWED_AT }, { body: "" }, { inReplyTo: 777 }]) held({ reviews: [inThread], threads: [root("Q1"), { ...root("Q9", 777), reviewId: 3 }, reply(over)] });
  });

  it("the necessity question (#1657) is held although answered, and the reason says so", () => {
    expect(run(until({ reviews: [inThread], threads: [root("N1"), reply()] }))).toMatchObject({ kind: "done", outcome: "re-review-waiting", reason: expect.stringMatching(/N1 is open and the author has replied since \(1 reply, the last in an item's thread at 2026-12-31T17:48:02Z\): whether the change is needed is the maintainer's decision/) });
  });

  it("the judge stays strict: a reply that answers nothing asks for nothing", () => {
    expect(run([...until({ conversation: [comment({ body: "done" })] }), ...verdict("B2", "not-addressed")])).toMatchObject({ kind: "done", outcome: "re-review-waiting", reason: expect.stringContaining("not addressed") });
  });

  it("at the round cap replies get the one hold, not another review", () => {
    const three = [1, 2, 3].map((id) => ({ ...inBody, id, submittedAt: `2026-12-31T1${id}:00:00Z` }));
    expect(moved(run(until({ reviews: three, conversation: [comment()] })))).toMatchObject({ to: "gl:awaiting-author" });
  });

  it("the maintainer's own pull request is left alone, replied or not", () => {
    const own = until({ conversation: [comment({ author: "maintainer" })] });
    expect(run(own, set({}, { includeAuthor: false }, { loop: { author: "maintainer", includeAuthor: true } }), pull("maintainer"))).toMatchObject({ outcome: "re-review-waiting", reason: expect.stringContaining("route.includeAuthor is false") });
  });

  it("off: a reply without a commit asks for nothing, and the write's key is as it was", () => {
    const off = set({ onReply: false });
    expect(run(until({ conversation: [comment()] }), off)).toMatchObject({ outcome: "re-review-waiting", reason: expect.stringContaining("no commit by the author since") });
    const old = { ...inBody, body: body(B2, OLD) };
    const pushed = until({ reviews: [old], conversation: [comment()] }).map((e) => ((e.payload as { producer: { executorId: string } }).producer.executorId === "graphloom.github/list-pull-commits" ? list("list-pull-commits", [OLD, HEAD].map((sha) => ({ sha, parents: ["0".repeat(40)], message: "m", author: "contributor", authoredDate: "2026-12-31T16:00:00Z", committedDate: "2026-12-31T16:00:00Z" })))[0]! : e));
    expect(JSON.stringify(run(pushed, off))).not.toContain("The author is contributor");
    expect(moved(run([...pushed, ...verdict("B2", "addressed")], off)).idempotencyKey).toBe(`rereview-${HEAD.slice(0, 12)}-intake-review`);
  });
});

describe("which replies count", () => {
  const last = graphloomReviews([inThread], "maintainer")[0]!;
  it("the hook's reading and the run's agree on a thread of the review", () => {
    const open: OpenItem[] = [{ id: "Q1", text: "", commentId: 500 }];
    expect(authorReplies(last, open, [{ id: 501, inReplyTo: 500, user: "Contributor", createdAt: REPLIED_AT, body: "x" }], [], "contributor")).toEqual([{ id: 501, kind: "thread", at: REPLIED_AT }]);
    expect(listedReplies(last, [{ id: 501, kind: "thread", at: REPLIED_AT, rootId: 500, reviewId: 90 }])).toEqual([{ id: 501, kind: "thread", at: REPLIED_AT }]);
    expect(authorReplies(last, open, [], [{ id: 1, author: null, createdAt: REPLIED_AT, body: "x" }], null)).toEqual([]);
  });
});
