// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Route (docs/design-pr-maintain.md §15; it folds in pr-triage): a pull request the graph has prepared (no branch work due,
 * its CI runs approved, its kind label and milestone set) is moved to the stage that acts next with one guarded
 * transition of its stage label: red CI to `gl:awaiting-author` with one hold
 * comment (not on a head behind its base, whose failure may be the old base's); green CI to `gl:intake-review` (a feature) or `gl:code-review` (a fix). A documents-only pull request is not routed and
 * gets no label: no review graph reads it, and the maintainer decides. Every condition is read again here. With `route.ci: "ignore"` (§21)
 * CI is neither waited for nor read: the target is the kind's, and GraphLoom's reviews say whether the head is still Route's.
 * The state machine reads the run's evidence and says what is next, with no state of its own, so the graph and its
 * validator replay it alike. It writes only `gl:` stage labels and the hold comment; it runs no model and no code.
 */
import type { EvidenceRecord } from "@graphloom/sdk";
import {
  CODING_AGENT,
  CREATE_ISSUE_COMMENT,
  DESCRIBE_STAGE,
  GET_PULL,
  LIST_CHECK_SUITES,
  LIST_COMMIT_STATUSES,
  LIST_ISSUE_COMMENTS,
  LIST_PULL_REVIEWS,
  ROUTE_STAGE,
  STAGE_AWAITING_AUTHOR,
  STAGE_INTAKE_REVIEW,
  STAGE_LABELS,
  STAGE_CODE_REVIEW,
  TRANSITION_STAGE_LABEL,
} from "./constants.js";
import { headApproved, type NextJob, type Stale } from "./contributor.js";
import { agentRuns } from "./kit/evidence.js";
import { CLASSIFY_CONTRACT, parseClassification } from "./classify.js";
import { jobResults, short, type JobResult, type PullSnapshot } from "./evidence.js";
import { ignoresCi, KEPT_REASON, keptFromPipeline, type Profile } from "./profile.js";
import { graphloomReviews, reviewerOf } from "./rereview.js";
import { countedSuites, ignoredText, passes, type Suite } from "./suites.js";

const never: Stale = () => false;
const lower = (s: string): string => s.toLowerCase();
const clipped = (text: string, max = 300): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

export type RouteOutcome = "routed" | "route-waiting" | "route-dry-run" | "route-moved" | "superseded";

export type Routing =
  | { kind: "job"; job: NextJob }
  | { kind: "done"; outcome: RouteOutcome; reason: string; refs: string[] }
  | { kind: "failed"; reason: string; refs: string[] };

/** What CI says about a head. `pending` is never green: no CI, an unreadable CI and a CI still running all wait. */
export type CiState = { state: "green" } | { state: "red"; why: string } | { state: "pending"; why: string };

/** The CI state of a head from its check suites that count (suites.ts) and its combined commit status (docs/design-pr-maintain.md §15.3). */
export function ciState(listed: readonly Suite[] | undefined, statuses: { state?: unknown; totalCount?: unknown; complete?: unknown } | undefined): CiState {
  if (listed === undefined) return { state: "pending", why: "the check suites could not be read" };
  if (statuses === undefined) return { state: "pending", why: "the commit statuses could not be read" };
  const total = typeof statuses.totalCount === "number" ? statuses.totalCount : 0;
  const { counted: suites, ignored } = countedSuites(listed);
  if (listed.length === 0 && total === 0) return { state: "pending", why: "the head has no check suite and no commit status yet" };
  const waiting = suites.filter((s) => s.status !== "completed" || s.conclusion === "action_required");
  const failed = suites.filter((s) => s.status === "completed" && s.conclusion !== "action_required" && !passes(s));
  const statusState = typeof statuses.state === "string" ? statuses.state : "pending";
  if (failed.length > 0) return { state: "red", why: `${failed.length} check suite(s) did not pass (${[...new Set(failed.map((s) => String(s.conclusion ?? "none")))].join(", ")})` };
  if (total > 0 && (statusState === "failure" || statusState === "error")) return { state: "red", why: `a commit status is ${statusState}` };
  if (waiting.length > 0) return { state: "pending", why: `${waiting.length} check suite(s) have not completed or await approval` };
  if (suites.length === 0 && ignored > 0) return { state: "pending", why: `no check suite that counts yet; ${ignoredText(ignored)}` };
  if (total > 0 && statusState !== "success") return { state: "pending", why: `the combined commit status is ${statusState}` };
  if (statuses.complete === false) return { state: "pending", why: "not every commit status was read" };
  return { state: "green" };
}

/** The marker of the triage hold comment for one head and reason: a later run finds it and does not comment again. */
export const routeHoldMarker = (head: string, id: string): string => `<!-- graphloom-triage-hold: ${head} ${id} -->`;
const MARKER = /<!-- graphloom-triage-hold: ([0-9a-f]{40}) ([a-z-]+) -->/;
/** The merge queue's return of a pull request to its author (§19.5, removal.ts), which moves it to `gl:awaiting-author` too. */
const QUEUE_RETURN = /<!-- graphloom-merge-queue: /;

export function routeHoldComment(p: PullSnapshot, why: string): string {
  return [
    routeHoldMarker(p.headSha, "ci-red"),
    `GraphLoom's pull request routing stopped at ${short(p.headSha)}: CI is red (${why}).`,
    "",
    `It labelled this pull request \`${STAGE_AWAITING_AUTHOR}\`. Push a fix, or re-run the failed checks if they failed for an unrelated reason: it is routed again when the head changes or CI turns green.`,
  ].join("\n");
}

function latest(evidence: readonly EvidenceRecord[], executorId: string, stale: Stale): JobResult | undefined {
  const last = jobResults(evidence, executorId, ROUTE_STAGE).at(-1);
  return last !== undefined && last.failure !== undefined && stale(last.record) ? undefined : last;
}

/**
 * The classifier's lean Describe recorded for this run (§13.3), read from the run's evidence and never asked again: the label it
 * named and its confidence, or `undefined` when the classifier did not run, failed or named none.
 */
export function recordedLean(evidence: readonly EvidenceRecord[], stale: Stale = never): { label: string; confidence: string } | undefined {
  const result = jobResults(evidence, CODING_AGENT.id, DESCRIBE_STAGE, true).filter((r) => !(r.failure !== undefined && stale(r.record))).at(-1);
  if (result === undefined || result.failure !== undefined) return undefined;
  const run = agentRuns(evidence, CLASSIFY_CONTRACT).filter((r) => r.producer.stageId === DESCRIBE_STAGE).at(-1);
  if (run === undefined || run.status !== "completed") return undefined;
  const answer = parseClassification(run.output);
  return "problem" in answer || answer.label === null ? undefined : { label: answer.label, confidence: answer.confidence };
}

/** Reads of a pull request's comments Route makes looking for its marker. */
export const MAX_ROUTE_COMMENT_READS = 5;

/**
 * Route. `documentsOnly` is Describe's verdict (it needs no CI). The reads, in order: the pull request again (open, not
 * a draft, at the head, its labels), the hold comments when it carries `gl:awaiting-author` (only a triage hold may be
 * routed again), then for a code change the head's check suites and commit statuses (with `route.ci: "ignore"` the reviews instead);
 * then the one transition.
 */
export function routing(evidence: readonly EvidenceRecord[], p: PullSnapshot, profile: Pick<Profile, "owner" | "repo" | "maintain">, documentsOnly: boolean, stale: Stale = never): Routing {
  const { owner, repo } = profile;
  const config = profile.maintain.route;
  const head12 = short(p.headSha);
  const refs: string[] = [];
  const read = (executorId: string, input: Record<string, unknown>, summary: string): Routing => ({ kind: "job", job: { stageId: ROUTE_STAGE, executorId, effect: "read", input: { owner, repo, ...input }, summary, onFailure: "return" } });
  const waiting = (reason: string): Routing => ({ kind: "done", outcome: "route-waiting", reason, refs });
  if (config === undefined) return waiting("the profile's pr-maintain section has no route configuration");

  if (keptFromPipeline(profile.maintain, p.author)) return waiting(`not routed: ${KEPT_REASON}; nothing was written`);

  // (1) The pull request, read again now.
  const pullRead = latest(evidence, GET_PULL.id, stale);
  if (pullRead === undefined) return read(GET_PULL.id, { number: p.number }, `read pull request #${p.number} again: is it still at ${head12}, and which stage label does it carry?`);
  refs.push(pullRead.record.ref);
  const now = pullRead.failure === undefined ? (pullRead.github?.item as { state?: unknown; draft?: unknown; merged?: unknown; head?: { sha?: unknown }; labels?: unknown; mergeableState?: unknown } | undefined) : undefined;
  if (now === undefined) return waiting(`not routed: pull request #${p.number} could not be read again (${clipped(pullRead.failure ?? "no item")})`);
  if (now.state !== "open" || now.head?.sha !== p.headSha) {
    return { kind: "done", outcome: "superseded", refs, reason: `pull request #${p.number} is ${now.state !== "open" ? String(now.state ?? "not open") : `at ${short(String(now.head?.sha ?? ""))}`} now, not open at ${head12}: nothing was routed` };
  }
  if (now.draft === true) return waiting(`not routed: pull request #${p.number} is a draft`);
  const labels = Array.isArray(now.labels) ? now.labels.filter((l): l is string => typeof l === "string") : p.labels;
  const stages = labels.filter((l) => (STAGE_LABELS as readonly string[]).includes(lower(l))).map(lower);
  if (stages.length > 1) return waiting(`not routed: it carries more than one stage label (${stages.join(", ")}): the maintainer's to sort out`);
  const from = stages[0] ?? "";
  if (from !== "" && from !== STAGE_AWAITING_AUTHOR) return waiting(`not routed: it already carries ${from}, which another stage or the maintainer owns`);

  // (2) A pull request waiting on its author is routed again only if triage's own hold put it there.
  let ciWasRed = false;
  if (from === STAGE_AWAITING_AUTHOR) {
    const commentRead = latest(evidence, LIST_ISSUE_COMMENTS.id, stale);
    if (commentRead === undefined) return read(LIST_ISSUE_COMMENTS.id, { number: p.number, perPage: 100, maxPages: 10 }, `read the comments of pull request #${p.number}: did routing hold it?`);
    refs.push(commentRead.record.ref);
    const bodies = commentRead.failure === undefined && Array.isArray(commentRead.github?.items) ? (commentRead.github.items as Array<{ body?: unknown }>).map((c) => String(c.body ?? "")) : undefined;
    if (bodies === undefined) return waiting(`not routed: the comments could not be read (${clipped(commentRead.failure ?? "no items")})`);
    const holds = bodies.map((b) => MARKER.exec(b)).filter((m): m is RegExpExecArray => m !== null);
    // With CI ignored (§21) a hold routes on at once, so it must be what the label is there for: not one the merge queue's return (§19.5) followed.
    if (ignoresCi(profile.maintain) && (commentRead.github?.page as { complete?: unknown } | undefined)?.complete !== true) return waiting("not routed: the comments were not all read (more than 1000), so what put it on its author's side is not known");
    if (ignoresCi(profile.maintain) && bodies.map((b) => QUEUE_RETURN.test(b)).lastIndexOf(true) > bodies.map((b) => MARKER.test(b)).lastIndexOf(true)) return waiting("not routed: the merge queue returned it to its author, after routing's own hold");
    if (holds.length === 0) return waiting("not routed: it waits for its author on a review's open items, which a re-review request clears, not routing");
    ciWasRed = holds.at(-1)![1] === p.headSha;
  }

  // (3) The target stage.
  const has = (list: string[] | undefined): boolean => (list ?? []).some((l) => labels.some((x) => lower(x) === lower(l)));
  let to: string;
  let why: string;
  let red: string | undefined;
  if (documentsOnly) {
    return waiting("not routed: it changes documents only, which no review graph reads; the maintainer decides (no label is applied)");
  } else {
    let feature = has(profile.maintain.routing?.feature);
    let fix = has(profile.maintain.routing?.fix);
    // route.unknownKind (§15.7): a guess for the stage only; no kind label is written here.
    let guessed: string | undefined;
    if (!feature && !fix) {
      const mode = config.unknownKind ?? "wait";
      if (mode === "wait") return waiting("not routed: it carries no kind label yet (waiting for Describe's labels or the maintainer's)");
      const lean = mode === "lean" ? recordedLean(evidence, stale) : undefined;
      const inList = (list: string[] | undefined) => lean !== undefined && (list ?? []).some((l) => lower(l) === lower(lean.label));
      if (lean !== undefined && inList(profile.maintain.routing?.fix)) { fix = true; guessed = `kind not labelled: classifier leaned ${lean.label} at ${lean.confidence} confidence; routed as a fix`; }
      else if (lean !== undefined && inList(profile.maintain.routing?.feature)) { feature = true; guessed = `kind not labelled: classifier leaned ${lean.label} at ${lean.confidence} confidence; routed as a feature`; }
      else { feature = true; guessed = mode === "feature" ? "kind not labelled: route.unknownKind is feature; routed as a feature" : "kind not labelled: no classifier lean recorded; routed as a feature"; }
    }
    const reviewStage = (ci: string): [string, string] => {
      const intake = feature || config.intakeFirst === true;
      return [intake ? STAGE_INTAKE_REVIEW : STAGE_CODE_REVIEW, `${guessed !== undefined ? `${guessed}; ` : ""}${ci} and it is ${feature ? "a feature, which gets an intake review first" : intake ? "a fix, which gets an intake review first too (route.intakeFirst)" : "a fix, which goes to review"}`];
    };
    if (ignoresCi(profile.maintain)) {
      const reviewed = reviewStanding(from);
      if (typeof reviewed === "object") return reviewed;
      if (reviewed === "clean") {
        to = "";
        why = "routing's own red-CI hold no longer counts (route.ci: ignore), and GraphLoom's review of this head was clean, so the next stage follows from that review";
      } else [to, why] = reviewStage("CI was not read (route.ci: ignore)");
    } else {
      const suitesRead = latest(evidence, LIST_CHECK_SUITES.id, stale);
      if (suitesRead === undefined) return read(LIST_CHECK_SUITES.id, { sha: p.headSha, perPage: 100 }, `read the check suites of ${head12}: is CI settled?`);
      refs.push(suitesRead.record.ref);
      const statusRead = latest(evidence, LIST_COMMIT_STATUSES.id, stale);
      if (statusRead === undefined) return read(LIST_COMMIT_STATUSES.id, { sha: p.headSha }, `read the commit statuses of ${head12}: is CI settled?`);
      refs.push(statusRead.record.ref);
      const suites = suitesRead.failure === undefined && Array.isArray(suitesRead.github?.items) && (suitesRead.github?.page as { complete?: unknown } | undefined)?.complete !== false ? (suitesRead.github.items as Suite[]) : undefined;
      const statuses = statusRead.failure === undefined ? (statusRead.github as { state?: unknown; totalCount?: unknown; complete?: unknown } | undefined) : undefined;
      const ci = ciState(suites, statuses);
      if (ci.state === "pending") return waiting(`not routed: CI of ${head12} is not settled (${ci.why}); routed once it is`);
      if (ci.state === "red") {
        if (ciWasRed && from === STAGE_AWAITING_AUTHOR) return waiting(`not routed: it waits for its author on this head's red CI (${ci.why}); routed again when the head changes or CI turns green`);
        // The failure may come from the old base, so the author is not asked to act on it (#579); a green one is reviewed at the head it pins.
        if ((typeof now.mergeableState === "string" && now.mergeableState !== "unknown" ? now.mergeableState : p.mergeableState) === "behind") return waiting(`not routed: CI is red (${ci.why}) on a head behind ${p.baseRef}, and the failure may come from the old base; routed once CI is green or the head is brought up to date`);
        to = STAGE_AWAITING_AUTHOR;
        why = `CI is red (${ci.why})`;
        red = ci.why;
      } else [to, why] = reviewStage("CI is green");
    }
  }
  // A pull request already waiting on its author, whose head changed and whose CI is still red, keeps its label: only this head's comment is new.
  const moves = from !== to;
  const target = to === "" ? "no stage label" : to;
  if (!moves && red === undefined) return waiting(`already ${to}`);

  // (4) The transition: one guarded write, bound to the head.
  if (config.dryRun) return { kind: "done", outcome: "route-dry-run", refs, reason: `would move pull request #${p.number} at ${head12} from ${from || "no stage label"} to ${target}: ${why}; route.dryRun is on, nothing was written` };
  const move = moves ? latest(evidence, TRANSITION_STAGE_LABEL.id, stale) : undefined;
  if (moves && move === undefined) {
    return { kind: "job", job: { stageId: ROUTE_STAGE, executorId: TRANSITION_STAGE_LABEL.id, effect: "write", input: { owner, repo, number: p.number, from, to, expectedHead: p.headSha, idempotencyKey: `route-${head12}-${to.slice(3) || "cleared"}` }, summary: `move pull request #${p.number} from ${from || "no stage label"} to ${target}`, onFailure: "return" } };
  }
  if (move !== undefined) refs.push(move.record.ref);
  const outcome = move === undefined ? "reconciled" : typeof move.github?.outcome === "string" ? move.github.outcome : undefined;
  if (move !== undefined && move.failure !== undefined && outcome === undefined) return { kind: "failed", refs, reason: `the stage label of pull request #${p.number} could not be moved to ${target}: ${clipped(move.failure)}` };
  if (move !== undefined && outcome === "stale") return { kind: "done", outcome: "superseded", refs, reason: `pull request #${p.number} moved past ${head12} while routing: its label was left alone` };
  if (move !== undefined && outcome === "moved") return { kind: "done", outcome: "route-moved", refs, reason: `pull request #${p.number}'s stage label was changed by someone else while routing (it carries ${String((move.github?.stageLabels as unknown[] | undefined)?.join(", ") || "none")}): left as it is` };
  if (outcome !== "updated" && outcome !== "reconciled") return { kind: "failed", refs, reason: `moving the stage label of pull request #${p.number} to ${target} ended ${outcome ?? "unknown"}: ${clipped(move?.failure ?? "no outcome")}` };

  // (5) Red CI also leaves one comment for the contributor, unless this head's is there.
  if (red !== undefined) {
    const marker = routeHoldMarker(p.headSha, "ci-red");
    const commentRead = jobResults(evidence, LIST_ISSUE_COMMENTS.id, ROUTE_STAGE).filter((r) => !(r.failure !== undefined && stale(r.record))).at(-1);
    if (commentRead === undefined) return read(LIST_ISSUE_COMMENTS.id, { number: p.number, perPage: 100, maxPages: 10 }, `read the comments of pull request #${p.number}: is this head's hold comment there?`);
    refs.push(commentRead.record.ref);
    const bodies = commentRead.failure === undefined && Array.isArray(commentRead.github?.items) ? (commentRead.github.items as Array<{ body?: unknown }>).map((c) => String(c.body ?? "")) : [];
    if (!bodies.some((b) => b.includes(marker))) {
      const comment = latest(evidence, CREATE_ISSUE_COMMENT.id, stale);
      if (comment === undefined) return { kind: "job", job: { stageId: ROUTE_STAGE, executorId: CREATE_ISSUE_COMMENT.id, effect: "write", input: { owner, repo, issueNumber: p.number, body: routeHoldComment(p, red), idempotencyKey: `route-hold-${head12}` }, summary: `comment on pull request #${p.number} that CI is red at ${head12}`, onFailure: "return" } };
      refs.push(comment.record.ref);
      if (comment.failure !== undefined) return { kind: "failed", refs, reason: `the comment on pull request #${p.number} could not be posted: ${clipped(comment.failure)}` };
    }
  }
  return { kind: "done", outcome: "routed", refs, reason: `moved pull request #${p.number} at ${head12} to ${target}: ${why}` };

  /**
   * With `route.ci: "ignore"` (§21), what GraphLoom's reviews say of the head: `none` when it is Route's to send to a review; `clean` when
   * routing's own hold sits on a head whose review was clean (a review graph starts once per head, so asking again would start none);
   * else the read, or why it is not Route's. The approval is read here too: CI, which kept an approved head waiting, no longer does.
   */
  function reviewStanding(stage: string): "none" | "clean" | Routing {
    const reviewsRead = latest(evidence, LIST_PULL_REVIEWS.id, stale);
    if (reviewsRead === undefined) return read(LIST_PULL_REVIEWS.id, { number: p.number, perPage: 100, maxPages: 3 }, `read the reviews of pull request #${p.number}: is ${head12} approved, or reviewed by GraphLoom already?`);
    refs.push(reviewsRead.record.ref);
    const items = reviewsRead.failure === undefined && Array.isArray(reviewsRead.github?.items) ? (reviewsRead.github.items as unknown[]) : undefined;
    if (items === undefined) return waiting(`not routed: the reviews could not be read (${clipped(reviewsRead.failure ?? "no items")})`);
    if ((reviewsRead.github?.page as { complete?: unknown } | undefined)?.complete !== true) return waiting("not routed: the reviews were not all read (more than 300)");
    const maintainer = profile.maintain.loop?.author;
    if (maintainer !== undefined && headApproved(items, maintainer, p.author, p.headSha, profile.maintain.merge?.selfApproval)) return waiting(`not routed: ${head12} is approved, so it needs no review stage`);
    const reviewer = reviewerOf(profile.maintain);
    const last = reviewer === undefined ? undefined : graphloomReviews(items, reviewer).at(-1);
    if (last === undefined) return "none";
    const here = last.head === p.headSha;
    if (stage === STAGE_AWAITING_AUTHOR && last.verdict !== "clean") return waiting(`not routed: it waits for its author on the open items of GraphLoom's review of ${short(last.head)}, which a re-review request clears, not routing`);
    if (!here) return "none";
    return stage === STAGE_AWAITING_AUTHOR ? "clean" : waiting(`not routed: GraphLoom reviewed ${head12} already ("${clipped(last.firstLine, 80)}"), and what comes next follows from that review`);
  }
}
